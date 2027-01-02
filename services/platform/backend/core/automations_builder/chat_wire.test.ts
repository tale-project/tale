import { describe, expect, it, vi } from 'vitest';

import { resolveTurnSampling } from '../../../lib/chat/effort';
import { loadStaticCatalogs } from '../lib/providers/load_system_config';
import {
  buildChatRequest,
  type ChatWireMessage,
  EmptyReplyError,
  parseChatReply,
} from './chat_wire';
import type { BuilderMessage } from './model_call';

const messages: BuilderMessage[] = [
  { role: 'system', content: 'GUIDE' },
  { role: 'user', content: 'JOB' },
  { role: 'user', content: 'WHAT THE LAST ATTEMPT LEARNED' },
  { role: 'assistant', content: 'ACTION' },
  { role: 'user', content: 'RESULT' },
];

function request(apiFormat: 'openai' | 'anthropic', baseUrl: string) {
  return buildChatRequest({
    apiFormat,
    baseUrl,
    modelId: 'vendor/model-1',
    apiKey: 'secret-key',
    messages,
    temperature: 0.1,
    maxTokens: 8000,
    // A model KNOWN not to reason: the one case in which the Anthropic body
    // keeps its temperature (see "temperature on the Anthropic wire").
    reasoningModel: false,
  });
}

describe('the OpenAI-compatible shape', () => {
  it('posts the whole conversation to the completions path', () => {
    const wire = request('openai', 'https://example.test/api/v1/');
    expect(wire.url).toBe('https://example.test/api/v1/chat/completions');
    expect(wire.headers.authorization).toBe('Bearer secret-key');
    expect(JSON.parse(wire.body)).toEqual({
      model: 'vendor/model-1',
      max_tokens: 8000,
      temperature: 0.1,
      messages,
    });
  });

  it('reads the reply text and the token counts', () => {
    expect(
      parseChatReply('openai', {
        choices: [{ message: { content: 'yaml action' } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      }),
    ).toEqual({
      content: 'yaml action',
      usage: { inputTokens: 120, outputTokens: 30, reported: true },
    });
  });
});

describe('the Anthropic shape', () => {
  it('hoists the system prompt and merges consecutive user turns', () => {
    const wire = request('anthropic', 'https://api.example.test');
    expect(wire.url).toBe('https://api.example.test/v1/messages');
    expect(wire.headers['x-api-key']).toBe('secret-key');
    expect(wire.headers['anthropic-version']).toBe('2023-06-01');
    expect(JSON.parse(wire.body)).toEqual({
      model: 'vendor/model-1',
      max_tokens: 8000,
      temperature: 0.1,
      system: 'GUIDE',
      // The restart seed's two user messages became one; the API rejects
      // two turns of the same role in a row.
      messages: [
        { role: 'user', content: 'JOB\n\nWHAT THE LAST ATTEMPT LEARNED' },
        { role: 'assistant', content: 'ACTION' },
        { role: 'user', content: 'RESULT' },
      ],
    });
  });

  it('joins the text blocks of the reply', () => {
    expect(
      parseChatReply('anthropic', {
        content: [
          { type: 'text', text: 'CAUSE: the node had no code.\n' },
          { type: 'text', text: '```yaml\nmethod: run_automation\n```' },
        ],
        usage: { input_tokens: 900, output_tokens: 210 },
      }),
    ).toEqual({
      content:
        'CAUSE: the node had no code.\n```yaml\nmethod: run_automation\n```',
      usage: { inputTokens: 900, outputTokens: 210, reported: true },
    });
  });
});

describe('what a reply used', () => {
  it('counts every share of an Anthropic prompt, the cached one included', () => {
    expect(
      parseChatReply('anthropic', {
        content: [{ type: 'text', text: 'yes' }],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 60,
          cache_creation: { ephemeral_1h_input_tokens: 20 },
          output_tokens: 5,
        },
      }).usage,
    ).toEqual({
      inputTokens: 960,
      cachedInputTokens: 800,
      cacheWriteInputTokens: 60,
      cacheWrite1hInputTokens: 20,
      outputTokens: 5,
      reported: true,
    });
  });

  it('reads the shares, and the charge, of an OpenAI-compatible reply', () => {
    expect(
      parseChatReply('openai', {
        choices: [{ message: { content: 'yes' } }],
        usage: {
          prompt_tokens: 960,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens: 25,
          completion_tokens_details: { reasoning_tokens: 20 },
          cost: 0.0042,
        },
      }).usage,
    ).toEqual({
      inputTokens: 960,
      cachedInputTokens: 800,
      outputTokens: 25,
      reasoningTokens: 20,
      chargedUsd: 0.0042,
      reported: true,
    });
  });

  it('tells a count the provider left out from a zero it reported', () => {
    const usage = (reported: unknown) =>
      parseChatReply('openai', {
        choices: [{ message: { content: 'yes' } }],
        usage: reported,
      }).usage;
    expect(usage(undefined)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      reported: false,
    });
    expect(usage({ prompt_tokens: 0, completion_tokens: 0 })).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      reported: true,
    });
  });
});

describe('temperature on the Anthropic wire', () => {
  function anthropicRequest(reasoningModel?: boolean) {
    return buildChatRequest({
      apiFormat: 'anthropic',
      ...(reasoningModel !== undefined ? { reasoningModel } : {}),
      baseUrl: 'https://api.example.test',
      modelId: 'claude-sonnet-5',
      apiKey: 'secret-key',
      messages,
      temperature: 0.7,
      maxTokens: 8000,
    });
  }

  it('drops the platform temperature for a reasoning model', () => {
    // Every model after Claude Opus 4.6 refuses a temperature other than the
    // default on every request, thinking or not — the platform's 0.7 would
    // 400 the whole turn before any reasoning pick mattered.
    expect(JSON.parse(anthropicRequest(true).body)).not.toHaveProperty(
      'temperature',
    );
  });

  it('drops it when the model is unknown', () => {
    // No catalog entry (a free-typed id on a custom connector): unknown
    // counts as reasoning, as on the openai-modern dialect — a non-reasoning
    // model merely samples at its own default.
    expect(JSON.parse(anthropicRequest(undefined).body)).not.toHaveProperty(
      'temperature',
    );
  });

  it('keeps it for a known non-reasoning model', () => {
    expect(JSON.parse(anthropicRequest(false).body)).toMatchObject({
      temperature: 0.7,
    });
  });
});

describe('reasoning controls on the body', () => {
  it('keeps both no-reasoning bodies byte-identical to their pre-reasoning shape', () => {
    // The exact strings the builders produced before `reasoning` and the
    // optional temperature existed — a caller that passes neither must get
    // the same bytes, key order included.
    expect(request('openai', 'https://example.test/api/v1/').body).toBe(
      JSON.stringify({
        model: 'vendor/model-1',
        max_tokens: 8000,
        temperature: 0.1,
        messages,
      }),
    );
    expect(request('anthropic', 'https://api.example.test').body).toBe(
      JSON.stringify({
        model: 'vendor/model-1',
        max_tokens: 8000,
        temperature: 0.1,
        system: 'GUIDE',
        messages: [
          { role: 'user', content: 'JOB\n\nWHAT THE LAST ATTEMPT LEARNED' },
          { role: 'assistant', content: 'ACTION' },
          { role: 'user', content: 'RESULT' },
        ],
      }),
    );
  });

  it('spells a thinking budget in the Anthropic dialect, with no temperature', () => {
    const wire = buildChatRequest({
      apiFormat: 'anthropic',
      baseUrl: 'https://api.example.test',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages,
      maxTokens: 12_288,
      reasoning: { kind: 'thinking', budgetTokens: 8192 },
    });
    expect(JSON.parse(wire.body)).toEqual({
      model: 'vendor/model-1',
      max_tokens: 12_288,
      thinking: { type: 'enabled', budget_tokens: 8192 },
      system: 'GUIDE',
      messages: [
        { role: 'user', content: 'JOB\n\nWHAT THE LAST ATTEMPT LEARNED' },
        { role: 'assistant', content: 'ACTION' },
        { role: 'user', content: 'RESULT' },
      ],
    });
  });

  it('spells an effort level in the OpenAI dialect', () => {
    const wire = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://example.test/api/v1/',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages,
      temperature: 0.7,
      maxTokens: 4096,
      reasoning: { kind: 'effort', value: 'high' },
    });
    expect(JSON.parse(wire.body)).toEqual({
      model: 'vendor/model-1',
      max_tokens: 4096,
      temperature: 0.7,
      reasoning_effort: 'high',
      messages,
    });
  });

  // The OpenAI surface knows three levels, so the top three steps land on
  // `high`; an off literal passes through, which is why a catalog declares it.
  it.each([
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['extra', 'high'],
    ['max', 'high'],
    ['none', 'none'],
    ['minimal', 'minimal'],
  ] as const)('folds the %s step onto the OpenAI level %s', (step, level) => {
    const wire = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://example.test/api/v1/',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages,
      maxTokens: 4096,
      reasoning: { kind: 'effort', value: step },
    });
    expect(JSON.parse(wire.body)).toMatchObject({ reasoning_effort: level });
  });

  // Anthropic's `output_config.effort` takes all five, so the picker's top
  // steps are NOT capped at high the way the OpenAI surface caps them — this
  // is the whole reason the fold lives here rather than in the resolver.
  it.each([
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['extra', 'xhigh'],
    ['max', 'max'],
  ] as const)(
    'spells the %s step as the Anthropic effort %s',
    (step, level) => {
      const wire = buildChatRequest({
        apiFormat: 'anthropic',
        reasoningModel: true,
        baseUrl: 'https://api.example.test',
        modelId: 'claude-sonnet-5',
        apiKey: 'secret-key',
        messages,
        temperature: 0.7,
        maxTokens: 4096,
        reasoning: { kind: 'effort', value: step },
      });
      const body: unknown = JSON.parse(wire.body);
      expect(body).toMatchObject({ output_config: { effort: level } });
      // The effort parameter is NOT a thinking budget: an effort pick must
      // never enable extended thinking behind the user's back — and the
      // model that takes effort is one that refuses a custom temperature.
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('temperature');
    },
  );

  it('ignores the knob the dialect cannot spell, and omits an absent temperature', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A thinking budget is an Anthropic-wire control: the OpenAI body has no
    // parameter for it — and the omitted temperature stays omitted rather
    // than defaulting.
    const openai = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://example.test/api/v1/',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages,
      maxTokens: 4096,
      reasoning: { kind: 'thinking', budgetTokens: 8192 },
    });
    expect(JSON.parse(openai.body)).toEqual({
      model: 'vendor/model-1',
      max_tokens: 4096,
      messages,
    });
    // And Anthropic has no off literal, so a catalog `reasoning.off` on an
    // anthropic-wire model leaves the parameter off rather than guessing.
    const anthropic = buildChatRequest({
      apiFormat: 'anthropic',
      reasoningModel: true,
      baseUrl: 'https://api.example.test',
      modelId: 'claude-sonnet-5',
      apiKey: 'secret-key',
      messages,
      temperature: 0.7,
      maxTokens: 4096,
      reasoning: { kind: 'effort', value: 'none' },
    });
    const body: unknown = JSON.parse(anthropic.body);
    expect(body).not.toHaveProperty('output_config');
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('temperature');
    // A drop is a misconfiguration, and says so — silence is what let both
    // shipped knob/wire mismatches survive unnoticed.
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('Claude Opus 5.5 and Fable 5.1 from the shipped catalog', () => {
  // Both answer a disabled or budgeted `thinking`, any sampling parameter
  // and a forced `tool_choice` with a 400. Resolved from the shipped entries
  // exactly as a chat turn resolves them, a body carries none of these at
  // any effort step — only the effort level itself, and on the Default step
  // not even that (the model's own default applies).
  const anthropic = loadStaticCatalogs().get('anthropic') ?? [];
  const turn: BuilderMessage[] = [
    { role: 'system', content: 'GUIDE' },
    { role: 'user', content: 'JOB' },
  ];
  const lookup = {
    name: 'lookup',
    description: 'Look something up.',
    parameters: { type: 'object', properties: {} },
  };

  it.each(
    ['claude-opus-5-5', 'claude-fable-5-1'].flatMap(
      (id) =>
        [
          [id, undefined, undefined],
          [id, 'max', 'max'],
          [id, 'extra', 'xhigh'],
        ] as const,
    ),
  )(
    '%s at effort %s sends only fields the model accepts',
    (id, effort, level) => {
      const entry = anthropic.find((model) => model.id === id);
      if (entry === undefined) throw new Error(`the catalog misses ${id}`);
      const sampling = resolveTurnSampling(entry, effort);
      const wire = buildChatRequest({
        apiFormat: 'anthropic',
        reasoningModel: entry.reasoning !== undefined,
        baseUrl: 'https://api.example.test',
        modelId: entry.id,
        apiKey: 'secret-key',
        messages: turn,
        tools: [lookup],
        maxTokens: sampling.maxTokens,
        ...(sampling.temperature !== undefined
          ? { temperature: sampling.temperature }
          : {}),
        ...(sampling.reasoning !== undefined
          ? { reasoning: sampling.reasoning }
          : {}),
      });
      const body: unknown = JSON.parse(wire.body);
      for (const refused of [
        'thinking',
        'temperature',
        'top_p',
        'top_k',
        'tool_choice',
      ]) {
        expect(body).not.toHaveProperty(refused);
      }
      // The 1M window leaves the whole 128K reply ceiling to the turn.
      expect(body).toMatchObject({ model: id, max_tokens: 128_000 });
      if (level === undefined) {
        expect(body).not.toHaveProperty('output_config');
      } else {
        expect(body).toMatchObject({ output_config: { effort: level } });
      }
    },
  );
});

/** The error a payload ends its call with. */
function failureOf(apiFormat: 'openai' | 'anthropic', payload: unknown): Error {
  try {
    parseChatReply(apiFormat, payload);
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('the payload was taken for a reply');
}

describe('unusable payloads', () => {
  it.each([
    ['openai' as const, { choices: [] }],
    ['openai' as const, { choices: [{ message: { content: '' } }] }],
    ['anthropic' as const, { content: [] }],
    ['anthropic' as const, {}],
  ])('refuses a %s payload with no text: %j', (apiFormat, payload) => {
    expect(() => parseChatReply(apiFormat, payload)).toThrow(
      'the model returned no text content',
    );
  });

  /** What a server answers that had sent its `200` and then could not. */
  const refused = (error: unknown, more: object = {}) => ({
    error,
    type: 'error',
    ...more,
  });
  it.each(['openai', 'anthropic'] as const)(
    'gives the provider’s own reason when a %s payload carries its error',
    (apiFormat) => {
      const failure = failureOf(apiFormat, refused({ message: 'GPU lost' }));
      expect(failure).not.toBeInstanceOf(EmptyReplyError);
      expect(failure).toMatchObject({
        message: 'the model provider answered with an error: GPU lost',
        status: 500,
      });
    },
  );

  it('keeps the status an error’s code names, and says when it gave no reason', () => {
    expect(
      failureOf('openai', refused({ message: 'slow down', code: 429 })),
    ).toMatchObject({
      message: 'the model provider answered with an error: slow down (429)',
      status: 429,
    });
    expect(
      failureOf('openai', { choices: [{ finish_reason: 'error' }] }).message,
    ).toBe('the model provider answered with an error: it gave no reason');
  });

  it('redacts a secret the provider repeats', () => {
    expect(
      failureOf(
        'openai',
        refused({
          message: 'rejected Authorization: Bearer sk-abcdef0123456789',
        }),
      ).message,
    ).not.toContain('abcdef0123456789');
  });

  it('carries what the failed call used, where the provider counted it', () => {
    const failure = failureOf(
      'openai',
      refused(
        { message: 'aborted' },
        { usage: { prompt_tokens: 3072, completion_tokens: 0 } },
      ),
    );
    expect(failure).toBeInstanceOf(EmptyReplyError);
    expect(failure).toMatchObject({
      message: 'the model provider answered with an error: aborted',
      usage: { inputTokens: 3072, outputTokens: 0, reported: true },
    });
  });

  it('keeps a reply that has text, and ignores an error that says nothing', () => {
    const message = { content: 'the answer' };
    expect(
      parseChatReply('openai', {
        choices: [{ message }],
        error: { message: 'a warning' },
      }).content,
    ).toBe('the answer');
    expect(failureOf('openai', { choices: [], error: null }).message).toBe(
      'the model returned no text content',
    );
  });

  it('refuses a non-object payload', () => {
    expect(() => parseChatReply('openai', 'nope')).toThrow(
      'the model returned a non-object payload',
    );
  });

  /**
   * A thinking-by-default model can spend its whole output cap reasoning
   * and answer nothing — the call happened and was billed. A well-formed
   * message with no text names itself, usage attached, so the caller can
   * book what it paid; a payload with no message at all stays a plain error.
   */
  it('names a well-formed reply with no text as EmptyReplyError, usage attached', () => {
    const openAi = (() => {
      try {
        parseChatReply('openai', {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                reasoning_content: 'hmm',
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 48 },
        });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(openAi).toBeInstanceOf(EmptyReplyError);
    expect(openAi).toMatchObject({
      message: 'the model returned no text content',
      usage: { inputTokens: 40, outputTokens: 48 },
    });
    const anthropic = (() => {
      try {
        parseChatReply('anthropic', {
          content: [{ type: 'thinking', thinking: 'hmm' }],
          usage: { input_tokens: 30, output_tokens: 48 },
        });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(anthropic).toBeInstanceOf(EmptyReplyError);
    expect(anthropic).toMatchObject({
      usage: { inputTokens: 30, outputTokens: 48 },
    });
    for (const [apiFormat, payload] of [
      ['openai', { choices: [] }],
      ['anthropic', {}],
    ] as const) {
      let thrown: unknown;
      try {
        parseChatReply(apiFormat, payload);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(EmptyReplyError);
    }
  });
});

describe('tools on the wire', () => {
  const tools = [
    {
      name: 'rag_search',
      description: 'Search the knowledge.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
  ];
  const toolTranscript = [
    { role: 'system' as const, content: 'GUIDE' },
    { role: 'user' as const, content: 'QUESTION' },
    {
      role: 'assistant' as const,
      content: 'Let me check.',
      toolCalls: [{ id: 'c1', name: 'rag_search', input: { query: 'x' } }],
    },
    {
      role: 'tool' as const,
      content: '',
      toolResults: [{ callId: 'c1', content: '{"hits":1}' }],
    },
  ];

  it('spells OpenAI tools, tool_calls, and role:tool turns', () => {
    const built = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://api.example.com',
      modelId: 'm',
      apiKey: 'k',
      messages: toolTranscript,
      tools,
      maxTokens: 800,
    });
    const body = JSON.parse(built.body) as Record<string, unknown>;
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'rag_search',
          description: 'Search the knowledge.',
          parameters: tools[0]?.parameters,
        },
      },
    ]);
    const wireMessages = body.messages as Array<Record<string, unknown>>;
    expect(wireMessages[2]).toEqual({
      role: 'assistant',
      content: 'Let me check.',
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'rag_search', arguments: '{"query":"x"}' },
        },
      ],
    });
    expect(wireMessages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: '{"hits":1}',
    });
  });

  it('spells Anthropic tools, tool_use blocks, and tool_result user turns', () => {
    const built = buildChatRequest({
      apiFormat: 'anthropic',
      baseUrl: 'https://api.example.com',
      modelId: 'm',
      apiKey: 'k',
      messages: toolTranscript,
      tools,
      maxTokens: 800,
    });
    const body = JSON.parse(built.body) as Record<string, unknown>;
    expect(body.system).toBe('GUIDE');
    expect(body.tools).toEqual([
      {
        name: 'rag_search',
        description: 'Search the knowledge.',
        input_schema: tools[0]?.parameters,
      },
    ]);
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'QUESTION' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          {
            type: 'tool_use',
            id: 'c1',
            name: 'rag_search',
            input: { query: 'x' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: '{"hits":1}' },
        ],
      },
    ]);
  });

  describe('the round after the tool budget is spent', () => {
    const withheld = (
      apiFormat: 'anthropic' | 'openai',
      extra: { toolCallingApi?: 'responses' } = {},
    ): Record<string, unknown> =>
      JSON.parse(
        buildChatRequest({
          apiFormat,
          baseUrl: 'https://api.example.com',
          modelId: 'm',
          apiKey: 'k',
          messages: toolTranscript,
          tools,
          toolsWithheld: true,
          maxTokens: 800,
          ...extra,
        }).body,
      ) as Record<string, unknown>;

    it('keeps the tools an Anthropic transcript of tool calls needs, and forbids calling them', () => {
      const body = withheld('anthropic');
      expect(body.tools).toHaveLength(1);
      expect(body.tool_choice).toEqual({ type: 'none' });
      expect(JSON.stringify(body.messages)).toContain('tool_use');
    });

    it('leaves the tools off the OpenAI-format wires, as before', () => {
      for (const body of [
        withheld('openai'),
        withheld('openai', { toolCallingApi: 'responses' }),
      ]) {
        expect(body).not.toHaveProperty('tools');
        expect(body).not.toHaveProperty('tool_choice');
      }
    });

    it('forbids nothing on a round that may call its tools', () => {
      const body = JSON.parse(
        buildChatRequest({
          apiFormat: 'anthropic',
          baseUrl: 'https://api.example.com',
          modelId: 'm',
          apiKey: 'k',
          messages: toolTranscript,
          tools,
          maxTokens: 800,
        }).body,
      ) as Record<string, unknown>;
      expect(body).not.toHaveProperty('tool_choice');
    });
  });

  it('keeps a tool-free body byte-identical to the pre-tools shape', () => {
    const before = request('anthropic', 'https://api.anthropic.com');
    const again = request('anthropic', 'https://api.anthropic.com');
    expect(again.body).toBe(before.body);
    expect(JSON.parse(before.body)).not.toHaveProperty('tools');
    const openai = request('openai', 'https://api.example.com');
    expect(JSON.parse(openai.body)).not.toHaveProperty('tools');
  });
});

describe('images on the wire', () => {
  const IMAGE = { mediaType: 'image/png', dataBase64: 'aWJt' };
  const ASK = 'What is in this picture?';

  function imageRequest(apiFormat: 'openai' | 'anthropic') {
    return buildChatRequest({
      apiFormat,
      baseUrl: 'https://example.test/api',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages: [
        { role: 'system', content: 'GUIDE' },
        { role: 'user', content: ASK, images: [IMAGE] },
      ],
      maxTokens: 512,
    });
  }

  it('spells an OpenAI user turn as content parts with a data URL', () => {
    const body = JSON.parse(imageRequest('openai').body);
    expect(body.messages).toEqual([
      { role: 'system', content: 'GUIDE' },
      {
        role: 'user',
        content: [
          { type: 'text', text: ASK },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,aWJt' },
          },
        ],
      },
    ]);
  });

  it('spells an Anthropic user turn as text + image blocks', () => {
    const body = JSON.parse(imageRequest('anthropic').body);
    expect(body.system).toBe('GUIDE');
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: ASK },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'aWJt',
            },
          },
        ],
      },
    ]);
  });

  it('carries an image-only turn without an empty text part', () => {
    const openai = JSON.parse(
      buildChatRequest({
        apiFormat: 'openai',
        baseUrl: 'https://example.test/api',
        modelId: 'm',
        apiKey: 'k',
        messages: [{ role: 'user', content: '', images: [IMAGE] }],
        maxTokens: 16,
      }).body,
    );
    expect(openai.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,aWJt' },
          },
        ],
      },
    ]);
  });

  it('ignores unresolved attachment refs — the body keeps its string shape', () => {
    const withRefs = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://example.test/api',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages: [
        {
          role: 'user',
          content: 'look',
          attachmentRefs: [
            { fileId: 'blob1', name: 'shot.png', mediaType: 'image/png' },
          ],
        },
      ],
      maxTokens: 16,
    });
    const plain = buildChatRequest({
      apiFormat: 'openai',
      baseUrl: 'https://example.test/api',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages: [{ role: 'user', content: 'look' }],
      maxTokens: 16,
    });
    expect(withRefs.body).toBe(plain.body);
  });
});

describe('the openai-modern dialect', () => {
  function modernRequest(reasoningModel?: boolean) {
    return buildChatRequest({
      apiFormat: 'openai',
      wireDialect: 'openai-modern',
      ...(reasoningModel !== undefined ? { reasoningModel } : {}),
      baseUrl: 'https://api.openai.example/v1',
      modelId: 'gpt-5.5',
      apiKey: 'secret-key',
      messages,
      temperature: 0.1,
      maxTokens: 8000,
    });
  }

  it('spells the cap max_completion_tokens, never max_tokens', () => {
    const body: unknown = JSON.parse(modernRequest(true).body);
    expect(body).toMatchObject({ max_completion_tokens: 8000 });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('drops the custom temperature for a reasoning model', () => {
    expect(JSON.parse(modernRequest(true).body)).not.toHaveProperty(
      'temperature',
    );
  });

  it('drops the custom temperature when the model is unknown', () => {
    // No catalog entry (an Azure deployment name): unknown counts as
    // reasoning — the provider 400s on a temperature it does not take,
    // while a non-reasoning model just samples at its default.
    expect(JSON.parse(modernRequest(undefined).body)).not.toHaveProperty(
      'temperature',
    );
  });

  it('keeps the custom temperature for a known non-reasoning model', () => {
    expect(JSON.parse(modernRequest(false).body)).toMatchObject({
      temperature: 0.1,
    });
  });

  it('still spells a picked reasoning effort', () => {
    const wire = buildChatRequest({
      apiFormat: 'openai',
      wireDialect: 'openai-modern',
      reasoningModel: true,
      baseUrl: 'https://api.openai.example/v1',
      modelId: 'gpt-5.5',
      apiKey: 'secret-key',
      messages,
      maxTokens: 8000,
      reasoning: { kind: 'effort', value: 'high' },
    });
    expect(JSON.parse(wire.body)).toMatchObject({ reasoning_effort: 'high' });
  });

  it('never leaks into the anthropic body', () => {
    // max_tokens is MANDATORY on /v1/messages — the dialect refines the
    // openai format only (the schema refuses the combination on a connector;
    // the builder simply ignores it). The temperature follows the Anthropic
    // wire's own gate, not the dialect's.
    const wire = buildChatRequest({
      apiFormat: 'anthropic',
      wireDialect: 'openai-modern',
      reasoningModel: false,
      baseUrl: 'https://api.example.test',
      modelId: 'vendor/model-1',
      apiKey: 'secret-key',
      messages,
      temperature: 0.1,
      maxTokens: 8000,
    });
    const body: unknown = JSON.parse(wire.body);
    expect(body).toMatchObject({ max_tokens: 8000, temperature: 0.1 });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

describe('the Responses API shape', () => {
  const tools = [
    {
      name: 'rag_search',
      description: 'Search the knowledge.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
  ];
  const transcript = [
    { role: 'system' as const, content: 'GUIDE' },
    {
      role: 'user' as const,
      content: 'WHAT IS THIS?',
      images: [{ mediaType: 'image/png', dataBase64: 'AAAA' }],
    },
    {
      role: 'assistant' as const,
      content: 'Let me check.',
      toolCalls: [{ id: 'call_1', name: 'rag_search', input: { query: 'x' } }],
    },
    {
      role: 'tool' as const,
      content: '',
      toolResults: [{ callId: 'call_1', content: '{"hits":1}' }],
    },
    {
      role: 'assistant' as const,
      content: '',
      toolCalls: [{ id: 'call_2', name: 'rag_search', input: undefined }],
    },
    {
      role: 'tool' as const,
      content: '',
      toolResults: [{ callId: 'call_2', content: 'none' }],
    },
    { role: 'user' as const, content: 'THANKS' },
  ];

  function responsesRequest(
    overrides: Partial<Parameters<typeof buildChatRequest>[0]> = {},
  ) {
    return buildChatRequest({
      apiFormat: 'openai',
      wireDialect: 'openai-modern',
      toolCallingApi: 'responses',
      reasoningModel: true,
      baseUrl: 'https://api.openai.test/v1/',
      modelId: 'gpt-6.1-sol',
      apiKey: 'secret-key',
      messages: transcript,
      tools,
      temperature: 0.3,
      maxTokens: 4096,
      reasoning: { kind: 'effort', value: 'high' },
      extraHeaders: { 'x-attribution': 'tale' },
      ...overrides,
    });
  }

  it('posts the transcript as input items to the responses path', () => {
    const wire = responsesRequest();
    expect(wire.url).toBe('https://api.openai.test/v1/responses');
    expect(wire.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer secret-key',
      'x-attribution': 'tale',
    });
    expect(JSON.parse(wire.body)).toEqual({
      model: 'gpt-6.1-sol',
      instructions: 'GUIDE',
      max_output_tokens: 4096,
      reasoning: { effort: 'high' },
      tools: [
        {
          type: 'function',
          name: 'rag_search',
          description: 'Search the knowledge.',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
          },
          strict: false,
        },
      ],
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'WHAT IS THIS?' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { role: 'assistant', content: 'Let me check.' },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'rag_search',
          arguments: '{"query":"x"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: '{"hits":1}',
        },
        // A call-only assistant turn adds no empty message, and arguments
        // the model never sent read as an empty object.
        {
          type: 'function_call',
          call_id: 'call_2',
          name: 'rag_search',
          arguments: '{}',
        },
        { type: 'function_call_output', call_id: 'call_2', output: 'none' },
        { role: 'user', content: 'THANKS' },
      ],
      store: false,
    });
  });

  it('sends a temperature only for a model known not to reason', () => {
    expect(JSON.parse(responsesRequest().body)).not.toHaveProperty(
      'temperature',
    );
    expect(
      JSON.parse(responsesRequest({ reasoningModel: undefined }).body),
    ).not.toHaveProperty('temperature');
    expect(
      JSON.parse(responsesRequest({ reasoningModel: false }).body),
    ).toMatchObject({ temperature: 0.3 });
  });

  it('omits instructions, tools and reasoning it was not given', () => {
    const body: unknown = JSON.parse(
      responsesRequest({
        messages: [{ role: 'user', content: 'HI' }],
        tools: undefined,
        reasoning: undefined,
      }).body,
    );
    expect(body).toEqual({
      model: 'gpt-6.1-sol',
      max_output_tokens: 4096,
      input: [{ role: 'user', content: 'HI' }],
      store: false,
    });
  });

  // The Responses API takes all five steps, unlike Chat Completions' three,
  // and the off literals pass through.
  it.each([
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['extra', 'xhigh'],
    ['max', 'max'],
    ['none', 'none'],
    ['minimal', 'minimal'],
  ] as const)(
    'spells the %s step as the Responses effort %s',
    (step, level) => {
      const body: unknown = JSON.parse(
        responsesRequest({ reasoning: { kind: 'effort', value: step } }).body,
      );
      expect(body).toMatchObject({ reasoning: { effort: level } });
      expect(body).not.toHaveProperty('reasoning_effort');
    },
  );

  it('drops a thinking budget, which the Responses API cannot spell', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body: unknown = JSON.parse(
      responsesRequest({
        reasoning: { kind: 'thinking', budgetTokens: 2048 },
      }).body,
    );
    expect(body).not.toHaveProperty('reasoning');
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('refuses the pairing with an Anthropic-format connector', () => {
    expect(() =>
      responsesRequest({ apiFormat: 'anthropic', wireDialect: undefined }),
    ).toThrow(/Responses API/);
  });

  it('serves the shipped Sol 6.1 at every effort step its page lists', () => {
    const entry = loadStaticCatalogs()
      .get('openai')
      ?.find((model) => model.id === 'gpt-6.1-sol');
    if (entry === undefined) throw new Error('the catalog misses gpt-6.1-sol');
    for (const [effort, level] of [
      [undefined, undefined],
      ['low', 'low'],
      ['extra', 'xhigh'],
      ['max', 'max'],
    ] as const) {
      const sampling = resolveTurnSampling(entry, effort);
      const body: unknown = JSON.parse(
        buildChatRequest({
          apiFormat: 'openai',
          wireDialect: 'openai-modern',
          toolCallingApi: entry.toolCallingApi,
          reasoningModel: entry.reasoning !== undefined,
          baseUrl: 'https://api.openai.test/v1',
          modelId: entry.id,
          apiKey: 'secret-key',
          messages: [{ role: 'user', content: 'HI' }],
          tools,
          maxTokens: sampling.maxTokens,
          ...(sampling.temperature !== undefined
            ? { temperature: sampling.temperature }
            : {}),
          ...(sampling.reasoning !== undefined
            ? { reasoning: sampling.reasoning }
            : {}),
        }).body,
      );
      expect(body).not.toHaveProperty('temperature');
      if (level === undefined) {
        // Default: the model's own effort, never an off literal it refuses.
        expect(body).not.toHaveProperty('reasoning');
      } else {
        expect(body).toMatchObject({ reasoning: { effort: level } });
      }
    }
  });
});

describe('reported usage validity', () => {
  it.each([
    undefined,
    {},
    { prompt_tokens: -1, completion_tokens: 2 },
    { prompt_tokens: NaN, completion_tokens: 2 },
    { prompt_tokens: 1.2, completion_tokens: 2 },
  ])(
    'keeps missing or invalid counts distinguishable from reported zero',
    (usage) => {
      expect(
        parseChatReply('openai', {
          choices: [{ message: { content: 'answer' } }],
          usage,
        }).usage.reported,
      ).toBe(false);
    },
  );
  it('recognizes explicit reported zero on both direct wires', () => {
    expect(
      parseChatReply('openai', {
        choices: [{ message: { content: 'answer' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      }).usage.reported,
    ).toBe(true);
    expect(
      parseChatReply('anthropic', {
        content: [{ text: 'answer' }],
        usage: { input_tokens: 0, output_tokens: 0 },
      }).usage.reported,
    ).toBe(true);
  });
});

describe('the prompt cache on the wire', () => {
  const SHARED = 'THE AGENT’S INSTRUCTIONS';
  const PERSONAL = 'THE PERSON’S BLOCK';
  const tool = {
    name: 'rag_search',
    description: 'Search the knowledge base.',
    parameters: { type: 'object', properties: {} },
  };
  const conversation = (
    ...turns: ChatWireMessage[]
  ): Parameters<typeof buildChatRequest>[0] => ({
    apiFormat: 'anthropic',
    baseUrl: 'https://api.example.test',
    modelId: 'claude-sonnet-5',
    apiKey: 'secret-key',
    messages: [
      { role: 'system', content: `${SHARED}\n\n${PERSONAL}` },
      ...turns,
    ],
    maxTokens: 4000,
    tools: [tool],
    promptCache: { systemParts: [SHARED, PERSONAL] },
  });
  const body = (args: Parameters<typeof buildChatRequest>[0]) =>
    JSON.parse(buildChatRequest(args).body) as {
      system: unknown;
      messages: { role: string; content: { cache_control?: unknown }[] }[];
    };
  const marked = (blocks: { cache_control?: unknown }[]) =>
    blocks.map((block) => block.cache_control !== undefined);

  it('marks the shared instructions and the person’s block as Anthropic breakpoints', () => {
    expect(
      body(conversation({ role: 'user', content: 'hello' })).system,
    ).toEqual([
      { type: 'text', text: SHARED, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: PERSONAL, cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('keeps the conversation before the newest message, which carries the clock', () => {
    const sent = body(
      conversation(
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'next question\n\n[Current time: …]' },
      ),
    );
    expect(sent.messages.map((turn) => marked(turn.content))).toEqual([
      [false],
      [true],
      [false],
    ]);
  });

  it('keeps a tool round up to its results, which the next round sends again', () => {
    const sent = body(
      conversation(
        { role: 'user', content: 'question\n\n[Current time: …]' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'rag_search', input: {} }],
        },
        {
          role: 'tool',
          content: '',
          toolResults: [{ callId: 'call_1', content: 'a page' }],
        },
      ),
    );
    expect(sent.messages.map((turn) => marked(turn.content))).toEqual([
      [false],
      [false],
      [true],
    ]);
  });

  it('marks nothing in a conversation’s first message, but the system prompt', () => {
    const sent = body(conversation({ role: 'user', content: 'hello' }));
    expect(sent.messages.map((turn) => marked(turn.content))).toEqual([
      [false],
    ]);
  });

  it('spells a string turn as its one text block to carry the breakpoint', () => {
    const args = conversation(
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'next question' },
    );
    const sent = body({ ...args, tools: undefined });
    expect(sent.messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'first answer',
          cache_control: { type: 'ephemeral' },
        },
      ],
    });
    expect(sent.messages[2]).toEqual({
      role: 'user',
      content: 'next question',
    });
  });

  it('sends the system prompt as it is when the parts are not that prompt', () => {
    const sent = body({
      ...conversation({ role: 'user', content: 'hello' }),
      promptCache: { systemParts: ['SOMETHING ELSE'] },
    });
    expect(sent.system).toBe(`${SHARED}\n\n${PERSONAL}`);
  });

  it('marks nothing on a call that is not part of a conversation', () => {
    const { promptCache: _none, ...oneOff } = conversation(
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'next question' },
    );
    const sent = buildChatRequest(oneOff).body;
    expect(sent).not.toContain('cache_control');
    expect(JSON.parse(sent).system).toBe(`${SHARED}\n\n${PERSONAL}`);
  });

  it('leaves the OpenAI-compatible body as it is: those providers cache a prefix on their own', () => {
    const args = conversation(
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'next question' },
    );
    const { promptCache: _none, ...plain } = args;
    expect(buildChatRequest({ ...args, apiFormat: 'openai' }).body).toBe(
      buildChatRequest({ ...plain, apiFormat: 'openai' }).body,
    );
    expect(
      buildChatRequest({
        ...args,
        apiFormat: 'openai',
        toolCallingApi: 'responses',
      }).body,
    ).toBe(
      buildChatRequest({
        ...plain,
        apiFormat: 'openai',
        toolCallingApi: 'responses',
      }).body,
    );
  });
});

describe('cache breakpoints for a gateway that passes them to the vendor', () => {
  const SHARED = 'THE AGENT’S INSTRUCTIONS';
  const PERSONAL = 'THE PERSON’S BLOCK';
  const openRouter = (
    ...turns: ChatWireMessage[]
  ): Parameters<typeof buildChatRequest>[0] => ({
    apiFormat: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'anthropic/claude-sonnet-5',
    apiKey: 'sk-or',
    messages: [
      { role: 'system', content: `${SHARED}\n\n${PERSONAL}` },
      ...turns,
    ],
    maxTokens: 4000,
    promptCache: { systemParts: [SHARED, PERSONAL], contentBreakpoints: true },
  });
  const messagesOf = (args: Parameters<typeof buildChatRequest>[0]) =>
    (
      JSON.parse(buildChatRequest(args).body) as {
        messages: { role: string; content: unknown }[];
      }
    ).messages;
  const MARK = { type: 'ephemeral' };

  it('marks a tool round’s newest user message, which its next round sends again', () => {
    const sent = messagesOf(
      openRouter(
        { role: 'user', content: 'earlier question' },
        { role: 'assistant', content: 'earlier answer' },
        { role: 'user', content: 'question\n\n[Current time: …]' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'rag_search', input: {} }],
        },
        {
          role: 'tool',
          content: '',
          toolResults: [{ callId: 'call_1', content: 'a page' }],
        },
      ),
    );
    expect(sent[1]?.content).toBe('earlier question');
    expect(sent[3]?.content).toEqual([
      {
        type: 'text',
        text: 'question\n\n[Current time: …]',
        cache_control: MARK,
      },
    ]);
  });

  it('marks an image turn on its text part, never on the picture', () => {
    const sent = messagesOf(
      openRouter(
        {
          role: 'user',
          content: 'what is this?',
          images: [{ mediaType: 'image/png', dataBase64: 'AAAA' }],
        },
        { role: 'assistant', content: 'a cat' },
        { role: 'user', content: 'and now?' },
      ),
    );
    expect(sent[1]?.content).toEqual([
      { type: 'text', text: 'what is this?', cache_control: MARK },
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,AAAA' },
      },
    ]);
  });

  it('marks only the system prompt in a conversation’s first message', () => {
    const sent = messagesOf(openRouter({ role: 'user', content: 'hello' }));
    expect(sent[0]?.content).toEqual([
      { type: 'text', text: SHARED, cache_control: MARK },
      { type: 'text', text: PERSONAL, cache_control: MARK },
    ]);
    expect(sent[1]?.content).toBe('hello');
  });
});
