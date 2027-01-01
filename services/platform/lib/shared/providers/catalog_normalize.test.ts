import { IMAGE_GENERATION_TAG } from '@tale/shared/schemas/providers';
import { describe, expect, it } from 'vitest';

import {
  normalizeCatalogModel,
  normalizeCatalogPayload,
  readImageGenerationFacts,
  readImageGenerationFactsListing,
  type KnownModel,
} from './catalog_normalize';

/** Abridged real entry from OpenRouter `/api/v1/models` (2026-07-21). */
const OPENROUTER_CLAUDE = {
  id: 'anthropic/claude-sonnet-5',
  name: 'Anthropic: Claude Sonnet 5',
  context_length: 1_000_000,
  architecture: {
    modality: 'text+image+file->text',
    input_modalities: ['text', 'image', 'file'],
    output_modalities: ['text'],
    tokenizer: 'Claude',
  },
  pricing: {
    prompt: '0.000002',
    completion: '0.00001',
    web_search: '0.01',
  },
  top_provider: {
    context_length: 1_000_000,
    max_completion_tokens: 128_000,
    is_moderated: true,
  },
  supported_parameters: [
    'include_reasoning',
    'max_tokens',
    'reasoning',
    'response_format',
    'tool_choice',
    'tools',
  ],
};

/** Abridged real entry from the Vercel AI Gateway `/v1/models` (2026-07-21). */
const VERCEL_QWEN = {
  id: 'alibaba/qwen-3-14b',
  object: 'model',
  owned_by: 'alibaba',
  name: 'Qwen3-14B',
  context_window: 40_960,
  max_tokens: 16_384,
  type: 'language',
  tags: ['reasoning', 'tool-use'],
  modalities: { input: ['text'], output: ['text'] },
  supported_parameters: [
    'max_tokens',
    'temperature',
    'stop',
    'tools',
    'tool_choice',
    'reasoning',
    'include_reasoning',
  ],
  pricing: { input: '0.00000012', output: '0.00000024' },
};

describe('normalizeCatalogModel', () => {
  it('normalizes an OpenRouter entry (dialect A field names)', () => {
    const entry = normalizeCatalogModel(OPENROUTER_CLAUDE, 'openrouter');
    expect(entry).toEqual({
      id: 'anthropic/claude-sonnet-5',
      provider: 'openrouter',
      tags: ['chat', 'vision'],
      supportsTools: true,
      toolSupportStated: true,
      supportsVision: true,
      // A Claude gets the named-level knob like every other listing: the
      // OpenAI-compatible body it rides here has no thinking-budget
      // parameter, and declaring one dropped the user's pick from every
      // OpenRouter Claude turn.
      reasoning: { knob: 'effort' },
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      // $/token strings × 1e8 → cents per million tokens.
      pricing: { inputCentsPerMillion: 200, outputCentsPerMillion: 1000 },
    });
  });

  it('normalizes a Vercel AI Gateway entry (dialect B field names)', () => {
    const entry = normalizeCatalogModel(VERCEL_QWEN, 'vercel-ai-gateway');
    expect(entry).toEqual({
      id: 'alibaba/qwen-3-14b',
      provider: 'vercel-ai-gateway',
      tags: ['chat'],
      supportsTools: true,
      toolSupportStated: true,
      supportsVision: false,
      // Non-Anthropic family → the openai-style effort parameter.
      reasoning: { knob: 'effort' },
      contextWindow: 40_960,
      maxOutputTokens: 16_384,
      pricing: { inputCentsPerMillion: 12, outputCentsPerMillion: 24 },
    });
  });

  it('drops entries with no id or no positive context window', () => {
    expect(normalizeCatalogModel({ name: 'x' }, 'p')).toBeNull();
    expect(normalizeCatalogModel({ id: '' }, 'p')).toBeNull();
    expect(normalizeCatalogModel({ id: 'm' }, 'p')).toBeNull();
    expect(
      normalizeCatalogModel({ id: 'm', context_length: 0 }, 'p'),
    ).toBeNull();
    expect(normalizeCatalogModel('not-an-object', 'p')).toBeNull();
  });

  it('treats a max output at or above the context window as unreported', () => {
    const entry = normalizeCatalogModel(
      { id: 'm', context_length: 8192, max_output_tokens: 8192 },
      'p',
    );
    expect(entry?.maxOutputTokens).toBeUndefined();
  });

  it('omits reasoning when the source does not report it', () => {
    const entry = normalizeCatalogModel(
      { id: 'm', context_length: 4096, supported_parameters: ['max_tokens'] },
      'p',
    );
    expect(entry?.reasoning).toBeUndefined();
  });

  it('reads the prompt-cache prices both dialects publish', () => {
    // OpenRouter: `input_cache_read` / `input_cache_write` in dollars per
    // token beside `prompt` / `completion` — the vendor's hit and write
    // rates, which the gateway otherwise replaces with the input rate.
    const openrouter = normalizeCatalogModel(
      {
        ...OPENROUTER_CLAUDE,
        pricing: {
          prompt: '0.000002',
          completion: '0.00001',
          input_cache_read: '0.0000002',
          input_cache_write: '0.0000025',
        },
      },
      'openrouter',
    );
    expect(openrouter?.pricing).toEqual({
      inputCentsPerMillion: 200,
      outputCentsPerMillion: 1000,
      cacheReadCentsPerMillion: 20,
      cacheWriteCentsPerMillion: 250,
    });
    // The Vercel dialect spells the pair the same way beside input/output.
    const vercel = normalizeCatalogModel(
      {
        ...VERCEL_QWEN,
        pricing: {
          input: '0.00000012',
          output: '0.00000024',
          input_cache_read: '0.000000024',
        },
      },
      'vercel-ai-gateway',
    );
    expect(vercel?.pricing).toEqual({
      inputCentsPerMillion: 12,
      outputCentsPerMillion: 24,
      cacheReadCentsPerMillion: 2.4,
    });
  });

  it('drops a cache-hit price above the input price, keeping the write price', () => {
    // A hit that costs more than a miss is a listing glitch, not a rate:
    // without the field the gateway bills the hit at the input rate, which
    // is the ceiling a hit can honestly cost. A write above input is real
    // (Anthropic-style cache creation).
    const entry = normalizeCatalogModel(
      {
        ...OPENROUTER_CLAUDE,
        pricing: {
          prompt: '0.000002',
          completion: '0.00001',
          input_cache_read: '0.000003',
          input_cache_write: '0.0000025',
        },
      },
      'openrouter',
    );
    expect(entry?.pricing).toEqual({
      inputCentsPerMillion: 200,
      outputCentsPerMillion: 1000,
      cacheWriteCentsPerMillion: 250,
    });
  });

  it('omits pricing unless both sides are reported', () => {
    const entry = normalizeCatalogModel(
      { id: 'm', context_length: 4096, pricing: { input: '0.000001' } },
      'p',
    );
    expect(entry?.pricing).toBeUndefined();
    const free = normalizeCatalogModel(
      { id: 'm', context_length: 4096, pricing: { input: '0', output: '0' } },
      'p',
    );
    expect(free?.pricing).toEqual({
      inputCentsPerMillion: 0,
      outputCentsPerMillion: 0,
    });
  });

  it('tags embedding models as embedding, never chat', () => {
    const byType = normalizeCatalogModel(
      { id: 'e', context_window: 8192, type: 'embedding' },
      'p',
    );
    expect(byType?.tags).toEqual(['embedding']);
    const byModality = normalizeCatalogModel(
      {
        id: 'e2',
        context_window: 8192,
        modalities: { input: ['text'], output: ['embedding'] },
      },
      'p',
    );
    expect(byModality?.tags).toEqual(['embedding']);
    // OpenRouter spells the modality PLURAL — the shape its embeddings
    // listing actually serves (architecture.output_modalities).
    const byPluralModality = normalizeCatalogModel(
      {
        id: 'qwen/qwen3-embedding-8b',
        context_length: 32_768,
        architecture: {
          input_modalities: ['text'],
          output_modalities: ['embeddings'],
        },
      },
      'p',
    );
    expect(byPluralModality?.tags).toEqual(['embedding']);
  });

  it('admits explicitly declared transcription, without guessing from audio modalities', () => {
    const audioInput = {
      id: 'example-audio',
      context_window: 448,
      modalities: { input: ['audio'], output: ['text'] },
    };
    expect(
      normalizeCatalogModel({ ...audioInput, type: 'transcription' }, 'p')
        ?.tags,
    ).toEqual(['transcription']);
    expect(normalizeCatalogModel(audioInput, 'p')?.tags).toEqual(['chat']);
    expect(
      normalizeCatalogModel({ ...audioInput, type: 'language' }, 'p')?.tags,
    ).toEqual(['chat']);
    expect(
      normalizeCatalogModel(
        {
          ...audioInput,
          type: 'speech',
          modalities: { input: ['text'], output: ['audio'] },
        },
        'p',
      )?.tags,
    ).not.toContain('transcription');
  });

  it.each([undefined, 0, 128_000])(
    'normalizes OpenRouter pure STT without inventing context or token prices (%s)',
    (context_length) => {
      const entry = normalizeCatalogModel(
        {
          id: 'microsoft/mai-transcribe-2',
          context_length,
          architecture: {
            input_modalities: ['audio'],
            output_modalities: ['transcription'],
          },
          pricing: { prompt: '0.1', completion: '0' },
        },
        'openrouter',
      );
      expect(entry).toEqual({
        id: 'microsoft/mai-transcribe-2',
        provider: 'openrouter',
        tags: ['transcription'],
        supportsTools: false,
        supportsVision: false,
        contextWindow: context_length ?? 0,
      });
    },
  );

  // A duration-billed speech-to-text model publishes its USD per audio
  // second as its prompt price (Voxtral Mini: $0.001 a minute); a
  // token-billed one, or an implausible per-second figure, stays unpriced
  // and its transcriptions count toward request limits only.
  it('prices a duration-billed OpenRouter STT model per audio minute, and nothing else', () => {
    const stt = (pricing: Record<string, string>) =>
      normalizeCatalogModel(
        {
          id: 'mistralai/voxtral-mini-3b-2507',
          context_length: 0,
          architecture: {
            input_modalities: ['audio'],
            output_modalities: ['transcription'],
          },
          pricing,
        },
        'openrouter',
      );
    expect(
      stt({ prompt: '0.0000166667', completion: '0' })?.transcription,
    ).toEqual({ centsPerAudioMinute: 0.1 });
    // Token-billed (Gemini-style): no per-minute figure to read.
    expect(
      stt({ prompt: '0.000002', completion: '0.000012' }),
    ).not.toHaveProperty('transcription');
    // $0.10 a second is no plausible per-second rate.
    expect(stt({ prompt: '0.1', completion: '0' })).not.toHaveProperty(
      'transcription',
    );
  });

  it('keeps pure STT out of chat, vision, tools and reasoning selection', () => {
    const entry = normalizeCatalogModel(
      {
        id: 'explicit-asr',
        type: 'transcription',
        context_window: 0,
        modalities: { input: ['audio', 'image'], output: ['text'] },
        supported_parameters: ['tools', 'reasoning'],
        max_output_tokens: 4096,
        pricing: { input: '0.18', output: '0' },
      },
      'p',
    );
    expect(entry).toEqual({
      id: 'explicit-asr',
      provider: 'p',
      tags: ['transcription'],
      supportsTools: false,
      toolSupportStated: true,
      supportsVision: false,
      contextWindow: 0,
    });
  });

  it.each([
    { modalities: { input: ['audio'], output: ['text'] } },
    {
      architecture: {
        input_modalities: ['audio'],
        output_modalities: ['transcription', 'text'],
      },
    },
    { type: 'embedding' },
    { type: 'embedding', modalities: { output: ['transcription'] } },
    {
      type: 'transcription',
      modalities: { output: ['transcription', 'embeddings'] },
    },
    { type: 'speech', modalities: { input: ['text'], output: ['audio'] } },
    { type: 'transcription', context_window: -1 },
    { type: 'transcription', context_window: 'invalid' },
  ])(
    'does not admit an invalid/non-STT zero context entry (%j)',
    (metadata) => {
      expect(
        normalizeCatalogModel(
          { id: 'unsafe', context_window: 0, ...metadata },
          'p',
        ),
      ).toBeNull();
    },
  );

  it('assumes chat when the source gives no modality or type signal', () => {
    const entry = normalizeCatalogModel({ id: 'm', context_length: 4096 }, 'p');
    expect(entry?.tags).toEqual(['chat']);
    expect(entry?.supportsTools).toBe(false);
    expect(entry?.supportsVision).toBe(false);
  });

  it('marks media generators via outputsMedia and omits it for text-out models', () => {
    // Abridged real entry from OpenRouter `/api/v1/models` (2026-08-04):
    // Lyria is a MUSIC generator, listed image-in/text+audio-out with a 0
    // token price (billing is per clip) — without the outputsMedia fact it
    // reads as the cheapest vision chat model and auto-selection picks it.
    const lyria = normalizeCatalogModel(
      {
        id: 'google/lyria-3-clip-preview',
        context_length: 1_048_576,
        architecture: {
          modality: 'text+image->text+audio',
          input_modalities: ['text', 'image'],
          output_modalities: ['text', 'audio'],
        },
        pricing: { prompt: '0', completion: '0' },
      },
      'openrouter',
    );
    expect(lyria?.outputsMedia).toBe(true);
    expect(lyria?.supportsVision).toBe(true);
    const textOut = normalizeCatalogModel(
      {
        id: 'm',
        context_length: 4096,
        architecture: {
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
        },
      },
      'p',
    );
    expect(textOut?.outputsMedia).toBeUndefined();
  });

  it('tags image generators, whether or not they also write text', () => {
    // Abridged real entries from OpenRouter `/api/v1/models?output_modalities=image`
    // (2026-09-29): FLUX writes only images, Gemini's image model writes both.
    const flux = normalizeCatalogModel(
      {
        id: 'black-forest-labs/flux.2-pro',
        context_length: 46_864,
        architecture: {
          input_modalities: ['text', 'image'],
          output_modalities: ['image'],
        },
        pricing: { image_output: '0.00000732421875' },
        supported_parameters: ['seed'],
      },
      'openrouter',
    );
    expect(flux?.tags).toEqual(['vision', IMAGE_GENERATION_TAG]);
    expect(flux?.outputsMedia).toBe(true);
    const gemini = normalizeCatalogModel(
      {
        id: 'google/gemini-2.5-flash-image',
        context_length: 32_768,
        architecture: {
          input_modalities: ['image', 'text'],
          output_modalities: ['image', 'text'],
        },
        pricing: { prompt: '0.0000003', completion: '0.0000025' },
      },
      'openrouter',
    );
    expect(gemini?.tags).toEqual(['chat', 'vision', IMAGE_GENERATION_TAG]);
    expect(gemini?.outputsMedia).toBe(true);
    // A music generator is media too, but not an image generator.
    const music = normalizeCatalogModel(
      {
        id: 'google/lyria-3-clip-preview',
        context_length: 1_048_576,
        architecture: {
          input_modalities: ['text', 'image'],
          output_modalities: ['text', 'audio'],
        },
      },
      'openrouter',
    );
    expect(music?.tags).not.toContain(IMAGE_GENERATION_TAG);
  });

  it('keeps an image generator that publishes no window, and no other model', () => {
    // Abridged live entry from `/api/v1/models?output_modalities=image`
    // (2026-10-27): the Seedream 5.0 family lists a window of 0.
    const seedream = {
      id: 'bytedance-seed/seedream-5-0-lite',
      context_length: 0,
      architecture: {
        input_modalities: ['text', 'image'],
        output_modalities: ['image'],
      },
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['max_tokens', 'temperature', 'top_p'],
    };
    const entry = normalizeCatalogModel(seedream, 'openrouter');
    expect(entry?.contextWindow).toBe(0);
    expect(entry?.tags).toEqual(['vision', IMAGE_GENERATION_TAG]);
    expect(entry?.outputsMedia).toBe(true);
    // A model that also writes text is read as chat, which needs a window.
    expect(
      normalizeCatalogModel(
        {
          ...seedream,
          architecture: {
            input_modalities: ['text', 'image'],
            output_modalities: ['image', 'text'],
          },
        },
        'openrouter',
      ),
    ).toBeNull();
  });
});

describe('readImageGenerationFacts', () => {
  /** Abridged live entries from OpenRouter `/api/v1/images/models`
   * (2026-10-27). */
  const RECRAFT = {
    id: 'recraft/recraft-v4.1',
    supported_parameters: {
      aspect_ratio: {
        type: 'enum',
        values: ['1:1', '4:3', '3:4', '16:9', '9:16', 'auto'],
      },
      n: { type: 'range', min: 1, max: 6 },
      input_references: { type: 'range', min: 0, max: 1 },
    },
  };
  const RECRAFT_STYLES_VECTOR = {
    id: 'recraft/recraft-v4-styles-vector',
    supported_parameters: {
      aspect_ratio: { type: 'enum', values: ['1:1', '3:2', '2:3'] },
      input_references: { type: 'range', min: 1, max: 10 },
      output_format: { type: 'enum', values: ['svg'] },
    },
  };

  it('reads the aspect ratios, the reference range and the formats a model takes', () => {
    expect(readImageGenerationFacts(RECRAFT)).toEqual({
      id: 'recraft/recraft-v4.1',
      // `auto` lets the provider pick; it names no shape to ask for.
      facts: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
        referenceImages: { min: 0, max: 1 },
      },
    });
    expect(readImageGenerationFacts(RECRAFT_STYLES_VECTOR)?.facts).toEqual({
      aspectRatios: ['1:1', '3:2', '2:3'],
      referenceImages: { min: 1, max: 10 },
      outputFormats: ['svg'],
    });
  });

  it('leaves out what a model does not publish, and what is out of bounds', () => {
    // Meta's Muse Image lists no parameter at all, yet draws every shape.
    expect(
      readImageGenerationFacts({
        id: 'meta/muse-image',
        supported_parameters: {},
      }),
    ).toEqual({ id: 'meta/muse-image', facts: {} });
    expect(
      readImageGenerationFacts({
        id: 'example/odd',
        supported_parameters: {
          aspect_ratio: { type: 'range', min: 1, max: 2 },
          input_references: { type: 'range', min: 3, max: 1 },
          output_format: { type: 'enum', values: [] },
        },
      })?.facts,
    ).toEqual({});
    expect(readImageGenerationFacts({ supported_parameters: {} })).toBeNull();
  });

  it('keeps each fact on its own when another is out of bounds', () => {
    // Seventy shapes is more than the catalog keeps; the formats that mark a
    // vector model must survive it.
    const many = Array.from({ length: 70 }, (_, index) => `${index + 1}:1`);
    expect(
      readImageGenerationFacts({
        id: 'example/vector',
        supported_parameters: {
          aspect_ratio: { type: 'enum', values: many },
          output_format: { type: 'enum', values: ['svg'] },
        },
      })?.facts,
    ).toEqual({ outputFormats: ['svg'] });
    // An edit model that publishes its minimum but no maximum stays one.
    expect(
      readImageGenerationFacts({
        id: 'example/edit',
        supported_parameters: { input_references: { type: 'range', min: 1 } },
      })?.facts,
    ).toEqual({ referenceImages: { min: 1 } });
  });

  it('lets the first entry of an id decide it, even one that publishes nothing', () => {
    const facts = readImageGenerationFactsListing({
      data: [{ ...RECRAFT, supported_parameters: {} }, RECRAFT],
    });
    expect(facts.has('recraft/recraft-v4.1')).toBe(false);
  });

  it('keys a listing by model id and skips models that publish nothing', () => {
    const facts = readImageGenerationFactsListing({
      data: [
        RECRAFT,
        { ...RECRAFT, supported_parameters: {} },
        { id: 'meta/muse-image', supported_parameters: {} },
        RECRAFT_STYLES_VECTOR,
        'junk',
      ],
    });
    expect([...facts.keys()]).toEqual([
      'recraft/recraft-v4.1',
      'recraft/recraft-v4-styles-vector',
    ]);
    expect(facts.get('recraft/recraft-v4.1')?.referenceImages).toEqual({
      min: 0,
      max: 1,
    });
  });
});

describe('normalizeCatalogPayload', () => {
  it('reads a { data: [...] } payload and counts drops', () => {
    const { entries, droppedCount } = normalizeCatalogPayload(
      { data: [OPENROUTER_CLAUDE, { id: 'no-context' }, 42] },
      'openrouter',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('anthropic/claude-sonnet-5');
    expect(droppedCount).toBe(2);
  });

  it('reads a bare-array payload', () => {
    const { entries } = normalizeCatalogPayload([VERCEL_QWEN], 'v');
    expect(entries).toHaveLength(1);
  });

  it('deduplicates ids first-wins', () => {
    const { entries, droppedCount } = normalizeCatalogPayload(
      {
        data: [
          { id: 'm', context_length: 1000 },
          { id: 'm', context_length: 2000 },
        ],
      },
      'p',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.contextWindow).toBe(1000);
    expect(droppedCount).toBe(1);
  });

  it('yields nothing for an unrecognized payload shape', () => {
    expect(normalizeCatalogPayload({ models: [] }, 'p')).toEqual({
      entries: [],
      droppedCount: 0,
    });
    expect(normalizeCatalogPayload(null, 'p').entries).toEqual([]);
  });
});

describe('normalizeCatalogModel — bare listing entries', () => {
  /** What api.openai.com and most OpenAI-compatible servers publish on
   * `/v1/models`: the id and nothing about the window or the parameters. */
  const BARE = {
    id: 'qwen3-max',
    object: 'model',
    created: 1789726387,
    owned_by: 'system',
  };

  it('drops a bare entry unless a default window is on offer, then reads it as a neutral chat model', () => {
    expect(normalizeCatalogModel(BARE, 'qwen-cn')).toBeNull();
    expect(
      normalizeCatalogModel(BARE, 'qwen-cn', { defaultContextWindow: 128_000 }),
    ).toEqual({
      id: 'qwen3-max',
      provider: 'qwen-cn',
      tags: ['chat'],
      supportsTools: true,
      supportsVision: false,
      contextWindow: 128_000,
    });
  });

  it('keeps a published window and published parameters ahead of the default', () => {
    const published = normalizeCatalogModel(
      {
        ...BARE,
        context_length: 32_000,
        supported_parameters: ['temperature'],
      },
      'qwen-cn',
      { defaultContextWindow: 128_000 },
    );
    expect(published?.contextWindow).toBe(32_000);
    // The listing said which parameters it takes, and tools was not one.
    expect(published?.supportsTools).toBe(false);
    // An explicit zero window is still an absent one for a chat model.
    expect(
      normalizeCatalogModel({ ...BARE, context_length: 0 }, 'qwen-cn', {
        defaultContextWindow: 128_000,
      })?.contextWindow,
    ).toBe(128_000);
  });

  it('takes the window Tale knows for the model where the listing publishes none [PROV-R12]', () => {
    const known: KnownModel = {
      tags: ['chat'],
      supportsTools: true,
      supportsVision: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
    };
    const sizesOf = (
      row: Record<string, unknown>,
      knownModel: () => KnownModel | undefined = () => known,
    ) => {
      const entry = normalizeCatalogModel({ ...BARE, ...row }, 'qwen-cn', {
        defaultContextWindow: 128_000,
        knownModel,
      });
      return [entry?.contextWindow, entry?.maxOutputTokens];
    };
    expect(sizesOf({})).toEqual([1_000_000, 65_536]);
    expect(sizesOf({ context_length: 0 })).toEqual([1_000_000, 65_536]);
    // A row that says what the model takes but not how large it is, too.
    expect(sizesOf({ supported_parameters: ['tools'] })).toEqual([
      1_000_000, 65_536,
    ]);
    // A published window wins, in every spelling, larger or smaller: the
    // server knows what it serves the model with.
    expect(sizesOf({ context_length: 40_960 })).toEqual([40_960, 20_480]);
    expect(sizesOf({ context_window: 2_000_000 })).toEqual([2_000_000, 65_536]);
    expect(sizesOf({ max_model_len: 131_072 })).toEqual([131_072, 65_536]);
    // A model nobody knows, or known without a window, gets the default.
    expect(sizesOf({}, () => undefined)).toEqual([128_000, undefined]);
    expect(sizesOf({}, () => ({ ...known, contextWindow: 0 }))).toEqual([
      128_000, 65_536,
    ]);
    // A catalog that always publishes the window still loses a bare row.
    expect(
      normalizeCatalogModel(BARE, 'openrouter', { knownModel: () => known }),
    ).toBeNull();
  });

  it('reads the window a vLLM server was started with', () => {
    /** Abridged row of vLLM's own `/v1/models` (0.35): `max_model_len` is the
     * window it serves the model with, null for an adapter. */
    const VLLM = {
      id: 'meta-llama/Llama-3.3-70B-Instruct',
      object: 'model',
      created: 1789726387,
      owned_by: 'vllm',
      root: 'meta-llama/Llama-3.3-70B-Instruct',
      parent: null,
      max_model_len: 65_536,
    };
    const windowOf = (row: unknown) =>
      normalizeCatalogModel(row, 'vllm', { defaultContextWindow: 128_000 })
        ?.contextWindow;
    expect(windowOf(VLLM)).toBe(65_536);
    expect(windowOf({ ...VLLM, max_model_len: null })).toBe(128_000);
  });
});

describe('normalizeCatalogModel — undescribed gateway entries', () => {
  /** Abridged real row from a Bifrost gateway's `/v1/models` (2026-10-28):
   * a vendor model it routes, with a window and a price and nothing about
   * what the model takes. */
  const GATEWAY_GPT = {
    id: 'openai/gpt-5.6-luna',
    normalized_name: 'Gpt 5.6 Luna',
    created: 1780876800,
    context_length: 1_050_000,
    max_input_tokens: 1_050_000,
    max_output_tokens: 128_000,
    pricing: { prompt: '0.0000002000', completion: '0.0000012000' },
    owned_by: 'openai',
  };
  const CUSTOM = { defaultContextWindow: 128_000 };
  const knownGpt: KnownModel = {
    tags: ['chat'],
    supportsTools: true,
    supportsVision: true,
    reasoning: { knob: 'effort', off: 'none', toolsRequireOff: true },
  };

  it('reads an entry nothing describes as tool-capable and unable to see images', () => {
    expect(normalizeCatalogModel(GATEWAY_GPT, 'bifrost', CUSTOM)).toEqual({
      id: 'openai/gpt-5.6-luna',
      provider: 'bifrost',
      tags: ['chat'],
      supportsTools: true,
      supportsVision: false,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: { inputCentsPerMillion: 20, outputCentsPerMillion: 120 },
    });
    // Outside a custom provider's listing nothing is assumed.
    expect(normalizeCatalogModel(GATEWAY_GPT, 'p')?.supportsTools).toBe(false);
  });

  it("takes what Tale's catalogs know about the model, but never a wire's spelling", () => {
    const asked: string[] = [];
    const entry = normalizeCatalogModel(GATEWAY_GPT, 'bifrost', {
      ...CUSTOM,
      knownModel: (id) => {
        asked.push(id);
        return knownGpt;
      },
    });
    expect(asked).toEqual(['openai/gpt-5.6-luna']);
    expect(entry).toMatchObject({
      tags: ['chat', 'vision'],
      supportsTools: true,
      supportsVision: true,
      // The effort knob, without the off value or the tools rule one vendor's
      // wire needs: a gateway translates its own way.
      reasoning: { knob: 'effort' },
    });
    // Nor a thinking-token budget, which only one wire can spell.
    const budget = normalizeCatalogModel(GATEWAY_GPT, 'bifrost', {
      ...CUSTOM,
      knownModel: () => ({ ...knownGpt, reasoning: { knob: 'budget-tokens' } }),
    });
    expect(budget).not.toHaveProperty('reasoning');
    // A model Tale knows takes no tools keeps that fact.
    expect(
      normalizeCatalogModel(GATEWAY_GPT, 'bifrost', {
        ...CUSTOM,
        knownModel: () => ({ ...knownGpt, supportsTools: false }),
      })?.supportsTools,
    ).toBe(false);
  });

  it('takes the reply limit Tale knows where the listing gives none', () => {
    const { max_output_tokens: _, ...bare } = GATEWAY_GPT;
    const knownModel = () => ({ ...knownGpt, maxOutputTokens: 128_000 });
    const limitOf = (row: Record<string, unknown>) =>
      normalizeCatalogModel(row, 'bifrost', { ...CUSTOM, knownModel })
        ?.maxOutputTokens;
    expect(limitOf(bare)).toBe(128_000);
    // A row that describes the model but not its limit takes it too.
    expect(limitOf({ ...bare, supported_parameters: ['tools'] })).toBe(128_000);
    // A published limit wins; one as large as the window is no limit.
    expect(limitOf({ ...bare, max_output_tokens: 8_000 })).toBe(8_000);
    expect(limitOf({ ...bare, max_output_tokens: 1_050_000 })).toBe(128_000);
    // A window the shipped limit does not fit gets half the window.
    expect(limitOf({ ...bare, context_length: 100_000 })).toBe(50_000);
    // Neither an unknown model nor one that is no chat model is given one.
    expect(normalizeCatalogModel(bare, 'bifrost', CUSTOM)).not.toHaveProperty(
      'maxOutputTokens',
    );
    expect(
      normalizeCatalogModel(bare, 'bifrost', {
        ...CUSTOM,
        knownModel: () => ({ ...knownModel(), tags: ['embedding'] }),
      }),
    ).not.toHaveProperty('maxOutputTokens');
  });

  it('offers no model Tale knows is not a chat model as one', () => {
    // An embedding model is offered as the embedding model it is.
    const embedding = normalizeCatalogModel(
      { ...GATEWAY_GPT, id: 'openai/text-embedding-3-small' },
      'bifrost',
      {
        ...CUSTOM,
        knownModel: () => ({
          tags: ['embedding'],
          supportsTools: false,
          supportsVision: false,
        }),
      },
    );
    expect(embedding).toMatchObject({
      tags: ['embedding'],
      supportsTools: false,
      supportsVision: false,
    });
    expect(embedding).not.toHaveProperty('reasoning');
    // A speech model is offered as nothing: its row says nothing about the
    // endpoint's speech API.
    const speech = normalizeCatalogModel(
      { ...GATEWAY_GPT, id: 'openai/whisper-1' },
      'bifrost',
      {
        ...CUSTOM,
        knownModel: () => ({
          tags: ['transcription'],
          supportsTools: false,
          supportsVision: false,
        }),
      },
    );
    expect(speech).toMatchObject({
      tags: [],
      supportsTools: false,
      supportsVision: false,
    });
  });

  it('offers a model Tale knows draws images as the image generator it is', () => {
    /** Abridged real row from a Bifrost gateway's `/v1/models` (2026-11-03):
     * an image model with a price and no window. */
    const flare = normalizeCatalogModel(
      {
        id: 'openai/gpt-image-2.5-flare',
        normalized_name: 'Gpt Image 2.5 Flare',
        created: 1788825600,
        pricing: { prompt: '0.0000050000', completion: '0.0000300000' },
        owned_by: 'openai',
      },
      'bifrost',
      {
        ...CUSTOM,
        knownModel: () => ({
          tags: [IMAGE_GENERATION_TAG],
          supportsTools: false,
          supportsVision: true,
        }),
      },
    );
    expect(flare).toMatchObject({
      id: 'openai/gpt-image-2.5-flare',
      tags: ['vision', IMAGE_GENERATION_TAG],
      supportsTools: false,
      supportsVision: true,
      outputsMedia: true,
    });
    expect(flare).not.toHaveProperty('reasoning');
    // One Tale knows takes no images draws from words alone.
    expect(
      normalizeCatalogModel(
        { ...GATEWAY_GPT, id: 'openai/gpt-image-2' },
        'bifrost',
        {
          ...CUSTOM,
          knownModel: () => ({
            tags: [IMAGE_GENERATION_TAG],
            supportsTools: false,
            supportsVision: false,
          }),
        },
      ),
    ).toMatchObject({ tags: [IMAGE_GENERATION_TAG], supportsVision: false });
  });

  it('reads an unknown entry whose id names an image generator as one, and sees no images for it', () => {
    /** Real row from a Bifrost gateway's `/v1/models` (2026-11-03): a Gemini
     * image model it reaches over chat completions alone, with nothing but
     * its id. */
    const FLASH_IMAGE = {
      id: 'antigravity/gemini-3.1-flash-image',
      owned_by: '',
    };
    expect(normalizeCatalogModel(FLASH_IMAGE, 'bifrost', CUSTOM)).toEqual({
      id: 'antigravity/gemini-3.1-flash-image',
      provider: 'bifrost',
      tags: [IMAGE_GENERATION_TAG],
      supportsTools: false,
      supportsVision: false,
      outputsMedia: true,
      contextWindow: 128_000,
    });
    const tagsOf = (id: string) =>
      normalizeCatalogModel({ ...FLASH_IMAGE, id }, 'bifrost', CUSTOM)?.tags;
    expect(tagsOf('xai/grok-2-image')).toEqual([IMAGE_GENERATION_TAG]);
    expect(tagsOf('vertex/imagen-4.0-generate-001')).toEqual([
      IMAGE_GENERATION_TAG,
    ]);
    // A model that turns words or an image into an image draws.
    expect(tagsOf('fal/flux/text-to-image')).toEqual([IMAGE_GENERATION_TAG]);
    expect(tagsOf('fal/qwen-image-edit/image-to-image')).toEqual([
      IMAGE_GENERATION_TAG,
    ]);
    // The name is read from the id's last part, as whole words: a provider
    // called after images, a model that only imagines, one that embeds or
    // captions images and one that turns an image into a video are chat
    // models as before.
    expect(tagsOf('image-lab/llama-4-scout')).toEqual(['chat']);
    expect(tagsOf('xai/grok-imagine-video')).toEqual(['chat']);
    expect(tagsOf('bedrock/amazon.titan-embed-image-v1')).toEqual(['chat']);
    expect(tagsOf('salesforce/blip-image-captioning-large')).toEqual(['chat']);
    expect(tagsOf('fal/kling-video/v2.1/image-to-video')).toEqual(['chat']);
  });

  it('reads no id as an image generator where a catalog or the row says otherwise', () => {
    const FLASH_IMAGE = { id: 'antigravity/gemini-3.1-flash-image' };
    // Tale's catalogs know the model as a chat model.
    expect(
      normalizeCatalogModel(FLASH_IMAGE, 'bifrost', {
        ...CUSTOM,
        knownModel: () => knownGpt,
      }),
    ).toMatchObject({ tags: ['chat', 'vision'], supportsTools: true });
    // The row describes the model, and says it writes text.
    expect(
      normalizeCatalogModel(
        {
          ...FLASH_IMAGE,
          context_length: 32_000,
          architecture: {
            input_modalities: ['text'],
            output_modalities: ['text'],
          },
        },
        'bifrost',
        CUSTOM,
      )?.tags,
    ).toEqual(['chat']);
    // Outside a custom provider's listing nothing is assumed from a name.
    expect(
      normalizeCatalogModel({ ...FLASH_IMAGE, context_length: 32_000 }, 'p')
        ?.tags,
    ).toEqual(['chat']);
  });

  it('leaves an entry the listing describes to the listing', () => {
    const knownModel = () => knownGpt;
    // Parameters stated, tools not among them.
    expect(
      normalizeCatalogModel(
        { ...GATEWAY_GPT, supported_parameters: ['temperature'] },
        'bifrost',
        { ...CUSTOM, knownModel },
      ),
    ).toMatchObject({ supportsTools: false, supportsVision: false });
    // A type is a description too: a reranker is not read as a chat model
    // that takes tools.
    expect(
      normalizeCatalogModel({ ...GATEWAY_GPT, type: 'reranking' }, 'bifrost', {
        ...CUSTOM,
        knownModel,
      })?.supportsTools,
    ).toBe(false);
  });
});

describe('normalizeCatalogModel — embedding widths on a gateway', () => {
  /** Abridged real row from a Bifrost gateway's `/v1/models` (2026-11-02):
   * an embedding model it routes to OpenRouter, described in OpenRouter's
   * own words, with no vector width. */
  const GATEWAY_QWEN_EMBEDDING = {
    id: 'openrouter/qwen/qwen3-embedding-8b',
    canonical_slug: 'qwen/qwen3-embedding-8b',
    name: 'Qwen: Qwen3 Embedding 8B',
    context_length: 40_960,
    max_output_tokens: 32_000,
    architecture: {
      modality: 'text->embeddings',
      input_modalities: ['text'],
      output_modalities: ['embeddings'],
    },
    pricing: { prompt: '0.00000001', completion: '0' },
  };
  const CUSTOM = { defaultContextWindow: 128_000 };

  it("takes the width Tale's catalogs curate for the embedding model a row names", () => {
    const asked: string[] = [];
    const entry = normalizeCatalogModel(GATEWAY_QWEN_EMBEDDING, 'bifrost', {
      ...CUSTOM,
      embeddingWidth: (id) => {
        asked.push(id);
        return 1536;
      },
    });
    expect(asked).toEqual(['openrouter/qwen/qwen3-embedding-8b']);
    expect(entry).toMatchObject({
      id: 'openrouter/qwen/qwen3-embedding-8b',
      tags: ['embedding'],
      supportsTools: false,
      supportsVision: false,
      contextWindow: 40_960,
    });
    // The width alone: whether to recommend a model is a choice about the
    // curating catalog's own provider.
    expect(entry?.embedding).toEqual({ dimensions: 1536 });
  });

  it('carries no width the catalogs do not curate', () => {
    const entry = normalizeCatalogModel(GATEWAY_QWEN_EMBEDDING, 'bifrost', {
      ...CUSTOM,
      embeddingWidth: () => undefined,
    });
    expect(entry?.tags).toEqual(['embedding']);
    expect(entry).not.toHaveProperty('embedding');
    // Nor without a lookup to ask.
    expect(
      normalizeCatalogModel(GATEWAY_QWEN_EMBEDDING, 'bifrost', CUSTOM),
    ).not.toHaveProperty('embedding');
  });

  it('asks no width of an entry that is not an embedding model', () => {
    const asked: string[] = [];
    const embeddingWidth = (id: string) => {
      asked.push(id);
      return 1536;
    };
    const chat = normalizeCatalogModel(OPENROUTER_CLAUDE, 'bifrost', {
      ...CUSTOM,
      embeddingWidth,
    });
    const speech = normalizeCatalogModel(
      {
        id: 'openai/whisper-1',
        context_length: 0,
        architecture: { output_modalities: ['transcription'] },
      },
      'bifrost',
      { ...CUSTOM, embeddingWidth },
    );
    expect(asked).toEqual([]);
    expect(chat).not.toHaveProperty('embedding');
    expect(speech?.tags).toEqual(['transcription']);
    expect(speech).not.toHaveProperty('embedding');
  });

  it("gives a row that names a known embedding model by id alone that model's width", () => {
    const entry = normalizeCatalogModel(
      {
        id: 'openai/text-embedding-3-small',
        context_length: 8_191,
        pricing: { prompt: '0.00000002', completion: '0' },
      },
      'bifrost',
      {
        ...CUSTOM,
        knownModel: () => ({
          tags: ['embedding'],
          supportsTools: false,
          supportsVision: false,
        }),
        embeddingWidth: (id) =>
          id === 'openai/text-embedding-3-small' ? 1536 : undefined,
      },
    );
    expect(entry).toMatchObject({
      tags: ['embedding'],
      embedding: { dimensions: 1536 },
    });
  });
});
