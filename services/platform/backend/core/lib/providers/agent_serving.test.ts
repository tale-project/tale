// @vitest-environment node

/**
 * The agent-turn serving resolution, off the wire. Unpinned: the DIRECT pass
 * keeps today's serving (and its billing lane) for any org that serves the
 * model directly, the SUBSCRIPTION pass serves a broker/key default only when
 * the shared sanction approves the harness pair, and every dead end names the
 * problem. Pinned (`modelProvider`): the shared fail-closed split — the pin
 * decides the provider outright, and a pin that cannot serve throws instead
 * of falling back to a connector that could. The task lane's delegation onto
 * the same split is proven in `tasks/task_serving.test.ts`.
 */

import {
  harnessDefinitionSchema,
  providerDefinitionSchema,
  type ProviderDefinition,
} from '@tale/shared/schemas/providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionCtx } from '../ctx';

const { getProviderCatalog, resolveConnectors, loadHarnesses } = vi.hoisted(
  () => ({
    getProviderCatalog: vi.fn(),
    resolveConnectors: vi.fn(),
    loadHarnesses: vi.fn(),
  }),
);

vi.mock('./catalog_fetch', () => ({ getProviderCatalog }));
vi.mock('./org_providers', () => ({
  resolveProvidersForOrgId: resolveConnectors,
}));
vi.mock('./load_system_config', () => ({ loadHarnesses }));

import {
  AgentServingRefusal,
  type AgentTurnServing,
  resolveDefaultWorkflowServing,
  resolveWorkflowAgentServing,
  walkDirectServing,
} from './agent_serving';

const ORG = 'org_agent_serving';

/** Parsed through the schema so the fixture can never drift from the shape
 * the loader would deliver (same convention as task_serving.test.ts). */
function harness(
  slug: string,
  policy: { managed: boolean; byo: boolean },
  withSubscriptionDelivery: boolean,
  /** The declared managed-lane wire (absent = derived from the env keys). */
  gatewayWire?: 'anthropic' | 'openai-chat' | 'openai-responses',
) {
  return harnessDefinitionSchema.parse({
    slug,
    displayName: slug,
    credentialPolicy: policy,
    ...(gatewayWire !== undefined ? { gatewayWire } : {}),
    // An anthropic-wire harness (Claude Code) points ANTHROPIC_BASE_URL at the
    // gateway's `/anthropic` path; the serving reads this to decide the native
    // Anthropic harness lane. Mirror that for the subscription-delivery fixture.
    credentialEnvKeys: withSubscriptionDelivery
      ? ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'TALE_GATEWAY_TOKEN']
      : ['TALE_GATEWAY_TOKEN'],
    modelIdDialect: 'vendor-native',
    promptTransport: 'stdin-ndjson',
    capabilities: {
      planMode: false,
      steering: false,
      mcp: false,
      resume: false,
    },
    parser: 'hermes-jsonl',
    exec: {
      bin: 'test-harness',
      argv: [{ args: ['--workdir', '${workdir}'] }],
      stdin: { mode: 'json-envelope', envelope: [{ prompt: {} }] },
      ...(policy.managed && {
        env: { managed: { TALE_GATEWAY_TOKEN: '${gateway.token}' } },
      }),
    },
    ...(withSubscriptionDelivery && {
      subscription: {
        kind: 'env',
        tokenVar: 'ANTHROPIC_AUTH_TOKEN',
        baseUrlVar: 'ANTHROPIC_BASE_URL',
      },
    }),
  });
}

const ANTHROPIC: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'anthropic',
  displayName: 'Anthropic',
  apiFormat: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  catalog: { source: 'static' },
  auth: [
    { method: 'api-key' },
    {
      method: 'subscription-broker',
      constraints: { execution: 'sandbox', harness: 'claude-code' },
    },
  ],
});

const ZAI: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'z-ai',
  displayName: 'Z.ai',
  apiFormat: 'openai',
  baseUrl: 'https://api.z.ai/v1',
  catalog: { source: 'static' },
  auth: [
    {
      method: 'subscription-key',
      baseUrl: 'https://coding.z.ai/api/anthropic',
      apiFormat: 'anthropic',
      // The shipped fact: the anthropic-dialect coding door strips image
      // blocks for every model (live-verified 2026-08-26).
      imageInputs: 'dropped',
      constraints: { execution: 'sandbox', harness: 'claude-code' },
    },
  ],
});

const OPENROUTER: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'openrouter',
  displayName: 'OpenRouter',
  apiFormat: 'openai',
  baseUrl: 'https://openrouter.ai/api/v1',
  catalog: { source: 'openrouter-api' },
  auth: [{ method: 'api-key' }, { method: 'env' }],
});

/** The shipped `openrouter` with its Anthropic Messages door declared: a
 * STANDARD gateway provider (built-in implementation) that also serves the
 * Anthropic wire. */
const OPENROUTER_WITH_DOOR: ProviderDefinition = providerDefinitionSchema.parse(
  {
    ...OPENROUTER,
    harnessEndpoint: {
      baseUrl: 'https://openrouter.ai/api',
      apiFormat: 'anthropic',
    },
  },
);

/** An OpenAI-format connector that also exposes a native Anthropic endpoint
 * for anthropic-wire harnesses (mirrors the shipped `deepseek`). */
const DEEPSEEK: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'deepseek',
  displayName: 'DeepSeek',
  apiFormat: 'openai',
  baseUrl: 'https://api.deepseek.com',
  harnessEndpoint: {
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiFormat: 'anthropic',
  },
  catalog: { source: 'static' },
  auth: [{ method: 'api-key' }],
});

/** Default-credential rows by provider slug; the fake ctx serves them. */
let credentials: Record<string, unknown>;

const runQuery = vi.fn((_ref: unknown, args: { providerSlug: string }) =>
  Promise.resolve(credentials[args.providerSlug] ?? null),
);
const ctx = { runQuery } as unknown as ActionCtx;

const BROKER = { status: 'active', authMethod: 'subscription-broker' };
const DIRECT = { status: 'active', authMethod: 'api-key' };

async function shippedOpenAi() {
  const actual = await vi.importActual<typeof import('./load_system_config')>(
    './load_system_config',
  );
  const provider = actual
    .loadProviderDefinitions()
    .find((item) => item.name === 'openai');
  if (provider === undefined)
    throw new Error('missing shipped OpenAI provider');
  resolveConnectors.mockResolvedValue([provider]);
  getProviderCatalog.mockResolvedValue(
    actual.loadStaticCatalogs().get('openai'),
  );
  loadHarnesses.mockReturnValue(actual.loadHarnesses());
  return provider;
}

beforeEach(() => {
  vi.clearAllMocks();
  credentials = {};
  resolveConnectors.mockResolvedValue([ANTHROPIC, OPENROUTER, ZAI]);
  getProviderCatalog.mockResolvedValue([
    { id: 'claude-fable-5', tags: ['chat'] },
  ]);
  loadHarnesses.mockReturnValue([
    harness('claude-code', { managed: true, byo: true }, true),
    // Codex reads an OpenAI-style key but speaks the Responses API — the
    // shipped harness.yml declares the wire, mirrored here.
    harness('codex', { managed: true, byo: true }, false, 'openai-responses'),
  ]);
});

describe('shipped Sol 6.1 serving', () => {
  it('resolves the OpenAI pin through its Codex subscription with the exact vendor model id', async () => {
    await shippedOpenAi();
    credentials = { openai: BROKER };
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'gpt-6.1-sol',
        modelProvider: 'openai',
        harness: 'codex',
      }),
    ).resolves.toMatchObject({
      lane: 'subscription',
      providerSlug: 'openai',
      modelId: 'gpt-6.1-sol',
      apiBaseUrl: 'https://chatgpt.com/backend-api/codex',
      vision: { readable: true },
    });
  });

  it('permits a managed Responses harness and a raw no-tools LLM call', async () => {
    const provider = await shippedOpenAi();
    credentials = { openai: DIRECT };
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'gpt-6.1-sol',
        modelProvider: 'openai',
        harness: 'codex',
      }),
    ).resolves.toMatchObject({
      lane: 'gateway',
      providerSlug: 'openai',
      modelId: 'gpt-6.1-sol',
    });
    await expect(
      walkDirectServing(ctx, ORG, 'gpt-6.1-sol', [provider]),
    ).resolves.toMatchObject({
      target: { providerSlug: 'openai', modelId: 'gpt-6.1-sol' },
    });
  });

  // Listed, but not on the harness's wire: the refusal says so and names the
  // harness that can run it, instead of reporting the model as missing.
  it.each([undefined, 'openai'])(
    'refuses a managed chat-wire harness with provider pin %s, naming the Responses API',
    async (modelProvider) => {
      await shippedOpenAi();
      credentials = { openai: DIRECT };
      await expect(
        resolveWorkflowAgentServing(ctx, {
          organizationId: ORG,
          model: 'gpt-6.1-sol',
          modelProvider,
          harness: 'opencode',
        }),
      ).rejects.toThrow(
        'model "gpt-6.1-sol" takes tools only through the Responses API, which the "opencode" harness does not speak — run the agent on "codex", or pick another model',
      );
    },
  );
});

// #5353: Qwen Code's tools that take no arguments lose their input schema on
// Anthropic's API, so the shipped harness runs no model served through it —
// a Claude model behind an OpenAI-compatible connector, or any model of an
// Anthropic-format one. The refusal names the runtime and the model, where
// the turn used to fail at its first call with the upstream 400.
describe('shipped Qwen Code serving', () => {
  const REFUSAL =
    'is served through Anthropic\'s API, which the "qwen-code" harness cannot run: its tools lose their input schema there — run the agent on another harness, or pick another model';

  async function shippedHarnesses() {
    const actual = await vi.importActual<typeof import('./load_system_config')>(
      './load_system_config',
    );
    loadHarnesses.mockReturnValue(actual.loadHarnesses());
  }

  it.each([undefined, 'openrouter'])(
    'refuses a Claude model behind an OpenAI-compatible connector with provider pin %s',
    async (modelProvider) => {
      await shippedHarnesses();
      credentials = { openrouter: DIRECT };
      resolveConnectors.mockResolvedValue([OPENROUTER]);
      getProviderCatalog.mockResolvedValue([
        { id: 'anthropic/claude-haiku-5-5', tags: ['chat'] },
      ]);
      const turn = {
        organizationId: ORG,
        model: 'anthropic/claude-haiku-5-5',
        modelProvider,
      };

      await expect(
        resolveWorkflowAgentServing(ctx, { ...turn, harness: 'qwen-code' }),
      ).rejects.toThrow(`model "anthropic/claude-haiku-5-5" ${REFUSAL}`);
      await expect(
        resolveWorkflowAgentServing(ctx, { ...turn, harness: 'opencode' }),
      ).resolves.toMatchObject({ lane: 'gateway', providerSlug: 'openrouter' });
    },
  );

  it('refuses any model of an Anthropic-format connector, and serves another', async () => {
    await shippedHarnesses();
    credentials = { anthropic: DIRECT, openrouter: DIRECT };
    resolveConnectors.mockResolvedValue([ANTHROPIC, OPENROUTER]);
    getProviderCatalog.mockImplementation(
      (connector: { name: string }): Promise<Array<{ id: string }>> =>
        Promise.resolve(
          connector.name === 'anthropic'
            ? [{ id: 'm-1', tags: ['chat'] }]
            : [{ id: 'qwen/qwen3-coder', tags: ['chat'] }],
        ),
    );

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'm-1',
        modelProvider: 'anthropic',
        harness: 'qwen-code',
      }),
    ).rejects.toThrow(`model "m-1" ${REFUSAL}`);
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'qwen/qwen3-coder',
        harness: 'qwen-code',
      }),
    ).resolves.toEqual({
      lane: 'gateway',
      providerSlug: 'openrouter',
      modelId: 'qwen/qwen3-coder',
    });
  });
});

describe('resolveWorkflowAgentServing — direct pass', () => {
  it('serves a directly-served model on the gateway lane', async () => {
    credentials = { openrouter: DIRECT };
    getProviderCatalog.mockImplementation(
      (connector: { name: string }): Promise<Array<{ id: string }>> =>
        Promise.resolve(
          connector.name === 'openrouter'
            ? [{ id: 'anthropic/claude-fable-5', tags: ['chat'] }]
            : [],
        ),
    );

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'anthropic/claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'openrouter',
      modelId: 'anthropic/claude-fable-5',
    });
  });

  it('keeps a direct serving even when an earlier connector holds a broker default', async () => {
    // The org serves the model via OpenRouter today; adding an Anthropic
    // broker credential must not silently move the serving (and billing) to
    // the subscription lane.
    credentials = { anthropic: BROKER, openrouter: DIRECT };
    getProviderCatalog.mockImplementation(
      (connector: { name: string }): Promise<Array<{ id: string }>> =>
        Promise.resolve(
          connector.name === 'openrouter'
            ? [{ id: 'anthropic/claude-fable-5', tags: ['chat'] }]
            : [{ id: 'claude-fable-5', tags: ['chat'] }],
        ),
    );

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'anthropic/claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving.lane).toBe('gateway');
    expect(serving.providerSlug).toBe('openrouter');
  });
});

describe('non-chat catalog entries never serve agent turns', () => {
  it.each([
    { providerSlug: 'openrouter', credential: DIRECT, pinned: false },
    { providerSlug: 'openrouter', credential: DIRECT, pinned: true },
    { providerSlug: 'anthropic', credential: BROKER, pinned: false },
    { providerSlug: 'anthropic', credential: BROKER, pinned: true },
  ])(
    'refuses exact and equivalent STT references on $providerSlug (pinned: $pinned)',
    async ({ providerSlug, credential, pinned }) => {
      credentials = { [providerSlug]: credential };
      getProviderCatalog.mockResolvedValue([
        {
          id: 'vendor/audio-only',
          provider: providerSlug,
          tags: ['transcription'],
          contextWindow: 0,
          supportsTools: false,
          supportsVision: false,
        },
      ]);
      for (const model of ['vendor/audio-only', 'audio-only']) {
        await expect(
          resolveWorkflowAgentServing(ctx, {
            organizationId: ORG,
            model,
            harness: 'claude-code',
            ...(pinned ? { modelProvider: providerSlug } : {}),
          }),
        ).rejects.toThrow(
          /cannot serve|no configured provider serves|does not list/,
        );
      }
    },
  );

  it('refuses an image generator that takes no tools', async () => {
    credentials = { openrouter: DIRECT };
    getProviderCatalog.mockResolvedValue([
      {
        id: 'google/gemini-2.5-flash-image',
        provider: 'openrouter',
        tags: ['chat', 'vision', 'image-generation'],
        contextWindow: 32_768,
        supportsTools: false,
        supportsVision: true,
        outputsMedia: true,
      },
    ]);
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'google/gemini-2.5-flash-image',
        modelProvider: 'openrouter',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/cannot serve/);
  });

  it('does not replace an exact STT reference with an equivalent chat model', async () => {
    credentials = { openrouter: DIRECT };
    getProviderCatalog.mockResolvedValue([
      { id: 'vendor/shared', tags: ['transcription'], contextWindow: 0 },
      { id: 'other/shared', tags: ['chat'], contextWindow: 128_000 },
    ]);
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'vendor/shared',
        modelProvider: 'openrouter',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/cannot serve/);
  });
});

describe('resolveWorkflowAgentServing — subscription pass', () => {
  it('restricts OpenAI subscription models to the credential allowlist and uses native model ids', async () => {
    const openai = providerDefinitionSchema.parse({
      name: 'openai',
      displayName: 'OpenAI',
      apiFormat: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      catalog: { source: 'static' },
      auth: [
        {
          method: 'subscription-broker',
          baseUrl: 'https://chatgpt.com/backend-api/codex',
          constraints: { execution: 'sandbox', harness: 'codex' },
        },
      ],
    });
    resolveConnectors.mockResolvedValue([openai]);
    loadHarnesses.mockReturnValue([
      harness('codex', { managed: true, byo: true }, true, 'openai-responses'),
    ]);
    getProviderCatalog.mockResolvedValue([
      { id: 'gpt-5.5', tags: ['chat'] },
      { id: 'gpt-5.5-pro', tags: ['chat'] },
    ]);
    credentials = { openai: { ...BROKER, modelAllowlist: ['gpt-5.5'] } };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        modelProvider: 'openai',
        model: 'openai/gpt-5.5',
        harness: 'codex',
      }),
    ).resolves.toMatchObject({
      lane: 'subscription',
      modelId: 'gpt-5.5',
      apiBaseUrl: 'https://chatgpt.com/backend-api/codex',
    });
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        modelProvider: 'openai',
        model: 'gpt-5.5-pro',
        harness: 'codex',
      }),
    ).rejects.toThrow(/allowlist excludes/);
  });

  it('serves a broker-only org on the subscription lane', async () => {
    credentials = { anthropic: BROKER };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'subscription',
      providerSlug: 'anthropic',
      modelId: 'claude-fable-5',
      apiBaseUrl: 'https://api.anthropic.com',
      // The fixture entry declares no supportsVision → blind (text-only).
      vision: expect.objectContaining({ readable: false }),
    });
  });

  it('never re-queries a credential the direct pass already fetched', async () => {
    credentials = { anthropic: BROKER };

    await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    // One default-credential read per connector, shared across both passes.
    expect(runQuery).toHaveBeenCalledTimes(3);
  });

  it('resolves an equivalent id to the serving catalog spelling', async () => {
    credentials = { anthropic: BROKER };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'anthropic/claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      modelId: 'claude-fable-5',
    });
  });

  it("prefers the auth entry's dedicated coding endpoint over the API base", async () => {
    credentials = {
      'z-ai': { status: 'active', authMethod: 'subscription-key' },
    };
    getProviderCatalog.mockResolvedValue([{ id: 'glm-5', tags: ['chat'] }]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'glm-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      providerSlug: 'z-ai',
      apiBaseUrl: 'https://coding.z.ai/api/anthropic',
    });
  });

  it('refuses a harness other than the one the credential forces, naming it', async () => {
    credentials = { anthropic: BROKER };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'codex',
      }),
    ).rejects.toThrow(/"anthropic".*claude-code/s);
  });

  it('refuses a harness with no subscription delivery channel', async () => {
    credentials = { anthropic: BROKER };
    loadHarnesses.mockReturnValue([
      // Same policy split, but claude-code ships no `subscription` section.
      harness('claude-code', { managed: true, byo: true }, false),
    ]);

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/no subscription delivery/);
  });

  it("honors the default credential's model allowlist", async () => {
    credentials = {
      anthropic: { ...BROKER, modelAllowlist: ['claude-haiku-4-5'] },
    };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/no configured provider serves model "claude-fable-5"/);
  });

  it('skips a subscription connector whose catalog does not list the model', async () => {
    credentials = { anthropic: BROKER };
    getProviderCatalog.mockResolvedValue([
      { id: 'claude-haiku-4-5', tags: ['chat'] },
    ]);

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/no configured provider serves model "claude-fable-5"/);
  });

  it('reports an unreachable catalog instead of failing the walk on it', async () => {
    credentials = { anthropic: BROKER };
    getProviderCatalog.mockRejectedValue(new Error('catalog fetch timed out'));

    const refusal = resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });
    await expect(refusal).rejects.toThrow(
      /the catalog for "anthropic" was unreachable/,
    );
    // A refusal that names what it could not read: the credentials may
    // well serve the model once the catalog answers.
    await expect(refusal).rejects.toBeInstanceOf(AgentServingRefusal);
    await expect(refusal).rejects.toMatchObject({
      unreachable: ['anthropic'],
    });
  });

  it('refuses a model no credential serves on this runtime as a refusal read in full', async () => {
    credentials = { anthropic: BROKER };
    getProviderCatalog.mockResolvedValue([
      { id: 'claude-haiku-4-5', tags: ['chat'] },
    ]);

    const refusal = resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });
    await expect(refusal).rejects.toBeInstanceOf(AgentServingRefusal);
    await expect(refusal).rejects.toMatchObject({ unreachable: [] });
  });
});

describe('resolveWorkflowAgentServing — pinned', () => {
  /** Both lanes live: OpenRouter serves the model on a direct key AND
   * Anthropic holds a broker default — the constellation where the unpinned
   * walk lands on OpenRouter. */
  function bothLanesServe() {
    credentials = { anthropic: BROKER, openrouter: DIRECT };
    getProviderCatalog.mockImplementation(
      (connector: { name: string }): Promise<Array<{ id: string }>> =>
        Promise.resolve(
          connector.name === 'openrouter'
            ? [{ id: 'anthropic/claude-fable-5', tags: ['chat'] }]
            : [{ id: 'claude-fable-5', tags: ['chat'] }],
        ),
    );
  }

  it('serves a pinned subscription default even when a direct connector lists the model', async () => {
    bothLanesServe();

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      modelProvider: 'anthropic',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'subscription',
      providerSlug: 'anthropic',
      modelId: 'claude-fable-5',
      apiBaseUrl: 'https://api.anthropic.com',
      vision: expect.objectContaining({ readable: false }),
    });
  });

  it('serves a pinned direct default on the gateway lane, in its catalog spelling', async () => {
    bothLanesServe();

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      modelProvider: 'openrouter',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'openrouter',
      modelId: 'anthropic/claude-fable-5',
    });
  });

  it('honors a direct pin over the unpinned walk order', async () => {
    // Both connectors hold direct credentials; unpinned, anthropic (first in
    // shipped order) would win — the pin routes to the one the author chose.
    credentials = { anthropic: DIRECT, openrouter: DIRECT };
    getProviderCatalog.mockImplementation(
      (connector: { name: string }): Promise<Array<{ id: string }>> =>
        Promise.resolve(
          connector.name === 'openrouter'
            ? [{ id: 'anthropic/claude-fable-5', tags: ['chat'] }]
            : [{ id: 'claude-fable-5', tags: ['chat'] }],
        ),
    );

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      modelProvider: 'openrouter',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'openrouter',
      modelId: 'anthropic/claude-fable-5',
    });
  });

  it('never falls back to another provider when the pin cannot serve', async () => {
    // OpenRouter could serve this model directly — a refused anthropic pin
    // (codex is not the broker credential's forced harness) must throw, not
    // quietly route (and bill) the turn through OpenRouter.
    bothLanesServe();

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        modelProvider: 'anthropic',
        harness: 'codex',
      }),
    ).rejects.toThrow(/claude-code/);
  });

  it('throws when the pin names an unconfigured provider', async () => {
    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        modelProvider: 'mistral',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/pins provider "mistral", which is not configured/);
  });

  it('throws when the pinned provider has no active default credential', async () => {
    credentials = {
      anthropic: { status: 'disabled', authMethod: 'subscription-broker' },
    };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        modelProvider: 'anthropic',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/no active default credential/);
  });

  it('throws when the pinned direct catalog does not list the model', async () => {
    credentials = { openrouter: DIRECT };
    getProviderCatalog.mockResolvedValue([{ id: 'gpt-5', tags: ['chat'] }]);

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        modelProvider: 'openrouter',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(
      /provider "openrouter" cannot serve model "claude-fable-5"/,
    );
  });
});

/**
 * The subscription lane has no vision polyfill, so a serving's ability to see
 * images is a fact of the PATHWAY — the endpoint must forward image blocks
 * and the model must read them — not of a static per-model flag alone.
 */
describe('subscription serving reports whether images are readable', () => {
  it('reads Z.ai vision-capable GLM as blind: the coding door drops image blocks', async () => {
    credentials = {
      'z-ai': { status: 'active', authMethod: 'subscription-key' },
    };
    getProviderCatalog.mockResolvedValue([
      { id: 'glm-4.6v', tags: ['chat'], supportsVision: true },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'glm-4.6v',
      modelProvider: 'z-ai',
      harness: 'claude-code',
    });

    expect(serving.lane).toBe('subscription');
    if (serving.lane !== 'subscription') return;
    expect(serving.vision.readable).toBe(false);
    if (serving.vision.readable) return;
    expect(serving.vision.reason).toMatch(/silently drops image inputs/);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('cannot see images'),
    );
    warn.mockRestore();
  });

  it('reads a vision model on a forwarding endpoint as readable (unpinned pass too)', async () => {
    credentials = { anthropic: BROKER };
    getProviderCatalog.mockResolvedValue([
      { id: 'claude-fable-5', tags: ['chat'], supportsVision: true },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      providerSlug: 'anthropic',
      vision: { readable: true },
    });
  });

  it('reads a text-only model as blind on any subscription endpoint', async () => {
    credentials = { anthropic: BROKER };
    getProviderCatalog.mockResolvedValue([
      { id: 'claude-fable-5', tags: ['chat'], supportsVision: false },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      vision: { readable: false, reason: expect.stringMatching(/text-only/) },
    });
  });
});

/**
 * Providers that ship NO catalog: the credential's allowlist is the
 * availability set (Azure deployment names, the Nous Portal marketplace).
 * The provider files and the docs promised this; every lane used to gate on
 * the empty catalog instead, so such a connector could never serve.
 */
describe('catalog-less providers serve their credential allowlist', () => {
  const NOUS: ProviderDefinition = providerDefinitionSchema.parse({
    name: 'nous-portal',
    displayName: 'Nous Portal (Hermes)',
    apiFormat: 'openai',
    baseUrl: 'https://portal.nousresearch.com',
    catalog: { source: 'none' },
    auth: [
      {
        method: 'subscription-key',
        constraints: { execution: 'sandbox', harness: 'hermes' },
      },
    ],
  });
  const AZURE: ProviderDefinition = providerDefinitionSchema.parse({
    name: 'azure',
    displayName: 'Azure OpenAI',
    apiFormat: 'openai',
    endpointMode: 'per-credential',
    catalog: { source: 'none' },
    auth: [{ method: 'api-key' }, { method: 'env' }],
  });

  beforeEach(() => {
    resolveConnectors.mockResolvedValue([NOUS, AZURE, OPENROUTER]);
    // The catalog fetch is never consulted for a catalog-less provider.
    getProviderCatalog.mockResolvedValue([]);
    loadHarnesses.mockReturnValue([
      harness('hermes', { managed: true, byo: true }, true),
      harness('claude-code', { managed: true, byo: true }, true),
    ]);
  });

  it('serves a pinned subscription marketplace model from the allowlist', async () => {
    credentials = {
      'nous-portal': {
        status: 'active',
        authMethod: 'subscription-key',
        modelAllowlist: ['hermes-4-405b'],
      },
    };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'hermes-4-405b',
      modelProvider: 'nous-portal',
      harness: 'hermes',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      providerSlug: 'nous-portal',
      modelId: 'hermes-4-405b',
      apiBaseUrl: 'https://portal.nousresearch.com',
    });
    expect(getProviderCatalog).not.toHaveBeenCalledWith(NOUS);
  });

  it('serves a pinned Azure deployment name on the gateway lane', async () => {
    credentials = {
      azure: {
        status: 'active',
        authMethod: 'api-key',
        modelAllowlist: ['gpt-5-eu-prod'],
      },
    };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'gpt-5-eu-prod',
      modelProvider: 'azure',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'azure',
      modelId: 'gpt-5-eu-prod',
    });
  });

  it('finds the deployment on the unpinned direct walk too', async () => {
    credentials = {
      azure: {
        status: 'active',
        authMethod: 'env',
        modelAllowlist: ['gpt-5-eu-prod'],
      },
      openrouter: DIRECT,
    };
    getProviderCatalog.mockResolvedValue([
      { id: 'anthropic/claude-fable-5', tags: ['chat'] },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'gpt-5-eu-prod',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'azure',
      modelId: 'gpt-5-eu-prod',
    });
  });

  it('serves nothing from a catalog-less credential with an empty allowlist', async () => {
    credentials = {
      azure: { status: 'active', authMethod: 'api-key' },
    };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'gpt-5-eu-prod',
        modelProvider: 'azure',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/provider "azure" cannot serve model "gpt-5-eu-prod"/);
  });
});

describe('resolveWorkflowAgentServing — native Anthropic harness lane', () => {
  it("routes a Claude Code session onto the connector's native Anthropic endpoint", async () => {
    // deepseek is OpenAI-format for the direct/API lane but exposes a native
    // Anthropic endpoint; an anthropic-wire harness (Claude Code) rides it so
    // the gateway forwards Anthropic through instead of down-converting.
    resolveConnectors.mockResolvedValue([DEEPSEEK]);
    credentials = { deepseek: DIRECT };
    getProviderCatalog.mockResolvedValue([
      { id: 'deepseek-v4-flash', tags: ['chat'] },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'deepseek-v4-flash',
      modelProvider: 'deepseek',
      harness: 'claude-code',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'deepseek',
      modelId: 'deepseek-v4-flash',
      anthropicHarnessLane: true,
    });
  });

  it('routes a Responses-wire harness (codex) onto the same endpoint for a custom chat-only connector', async () => {
    // The gateway serves deepseek as a custom OpenAI upstream that only
    // speaks chat completions; its Responses→Chat translation cannot hand
    // Codex a reasoning item the CLI echoes back, so DeepSeek refused every
    // tool-loop turn (400 "`reasoning_content` … must be passed back",
    // 2026-09-26). Responses→Anthropic on the vendor's own door keeps the
    // loop intact.
    resolveConnectors.mockResolvedValue([DEEPSEEK]);
    credentials = { deepseek: DIRECT };
    getProviderCatalog.mockResolvedValue([
      { id: 'deepseek-v4-flash', tags: ['chat'] },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'deepseek-v4-flash',
      modelProvider: 'deepseek',
      harness: 'codex',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'deepseek',
      modelId: 'deepseek-v4-flash',
      anthropicHarnessLane: true,
    });
  });

  it('keeps a Responses-wire harness (codex) on a STANDARD connector that declares the door', async () => {
    // The gateway's built-in openrouter implementation owns the Responses
    // wire itself — nothing is translated, so the OpenAI record serves it.
    resolveConnectors.mockResolvedValue([OPENROUTER_WITH_DOOR]);
    credentials = { openrouter: DIRECT };
    getProviderCatalog.mockResolvedValue([
      { id: 'anthropic/claude-sonnet-5', tags: ['chat'] },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'anthropic/claude-sonnet-5',
      modelProvider: 'openrouter',
      harness: 'codex',
    });

    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'openrouter',
      modelId: 'anthropic/claude-sonnet-5',
    });
  });

  it('keeps a chat-wire harness (opencode) on the OpenAI base for the same connector', async () => {
    loadHarnesses.mockReturnValue([
      harness('claude-code', { managed: true, byo: true }, true),
      harness('codex', { managed: true, byo: true }, false, 'openai-responses'),
      harness('opencode', { managed: true, byo: false }, false, 'openai-chat'),
    ]);
    resolveConnectors.mockResolvedValue([DEEPSEEK]);
    credentials = { deepseek: DIRECT };
    getProviderCatalog.mockResolvedValue([
      { id: 'deepseek-v4-flash', tags: ['chat'] },
    ]);

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'deepseek-v4-flash',
      modelProvider: 'deepseek',
      harness: 'opencode',
    });

    // Chat completions IS the upstream's own wire — no `anthropicHarnessLane`
    // flag, the OpenAI record serves it.
    expect(serving).toEqual({
      lane: 'gateway',
      providerSlug: 'deepseek',
      modelId: 'deepseek-v4-flash',
    });
  });
});

// A step on Default (tale-project/tale#4942): OpenCode, or a subscription's
// runtime.
describe('resolveDefaultWorkflowServing — a step that names no runtime', () => {
  const turnCtx = {} as ActionCtx;
  const args = { organizationId: ORG, model: 'claude-fable-5' };
  const SUBSCRIPTION: AgentTurnServing = {
    lane: 'subscription',
    providerSlug: 'anthropic',
    modelId: 'claude-fable-5',
    apiBaseUrl: 'https://api.anthropic.com',
    vision: { readable: true },
  };
  const DIRECTLY_SERVED: AgentTurnServing = {
    lane: 'gateway',
    providerSlug: 'openrouter',
    modelId: 'anthropic/claude-fable-5',
  };

  beforeEach(() => {
    loadHarnesses.mockReturnValue([
      harness('claude-code', { managed: true, byo: true }, true),
      harness('codex', { managed: true, byo: true }, true, 'openai-responses'),
      harness('cursor', { managed: false, byo: true }, true),
      harness('opencode', { managed: true, byo: false }, false, 'openai-chat'),
      harness('pi', { managed: true, byo: true }, false, 'openai-chat'),
    ]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('runs on OpenCode when a credential OpenCode can use serves the model', async () => {
    const resolve = vi.fn(async () => DIRECTLY_SERVED);
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).resolves.toEqual({ harness: 'opencode', serving: DIRECTLY_SERVED });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(turnCtx, {
      ...args,
      harness: 'opencode',
    });
  });

  it('runs on the runtime a subscription is bound to when only that subscription serves the model', async () => {
    const resolve = vi.fn(
      async (_ctx: ActionCtx, turn: { harness: string }) => {
        if (turn.harness !== 'claude-code') {
          throw new AgentServingRefusal(
            `no configured provider serves it on "${turn.harness}"`,
          );
        }
        return SUBSCRIPTION;
      },
    );
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).resolves.toEqual({ harness: 'claude-code', serving: SUBSCRIPTION });
    // The default first, then the managed runtimes a subscription can
    // drive; a byo-only runtime is never asked.
    expect(resolve.mock.calls.map(([, turn]) => turn.harness)).toEqual([
      'opencode',
      'claude-code',
    ]);
  });

  it('keeps the default’s refusal for a model another runtime serves directly', async () => {
    // A Responses-only model: Codex would run it, but nobody picked Codex.
    const refusal = new AgentServingRefusal(
      'model "gpt-6.1-sol" takes tools only through the Responses API',
    );
    const resolve = vi.fn(
      async (_ctx: ActionCtx, turn: { harness: string }) => {
        if (turn.harness === 'opencode') throw refusal;
        return DIRECTLY_SERVED;
      },
    );
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).rejects.toBe(refusal);
  });

  it('keeps the default’s refusal when nothing serves the model', async () => {
    const refusal = new AgentServingRefusal(
      'no configured provider serves model "claude-fable-5"',
    );
    const resolve = vi.fn(
      async (_ctx: ActionCtx, turn: { harness: string }) => {
        throw turn.harness === 'opencode' ? refusal : new Error('refused');
      },
    );
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).rejects.toBe(refusal);
    expect(console.warn).toHaveBeenCalledOnce();
  });

  it('keeps the default’s failure while a catalog it needed did not answer, trying no subscription', async () => {
    // Served directly and by a Claude subscription, with the direct
    // provider's catalog briefly unreachable: OpenCode's walk could not read it,
    // so its refusal says nothing about the credentials. The step must not
    // run on Claude Code, billed to the subscription, for that outage.
    const outage = new AgentServingRefusal(
      'no configured provider serves model "claude-fable-5" (the catalog for "openrouter" was unreachable)',
      ['openrouter'],
    );
    const resolve = vi.fn(
      async (_ctx: ActionCtx, turn: { harness: string }) => {
        if (turn.harness === 'opencode') throw outage;
        return SUBSCRIPTION;
      },
    );
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).rejects.toBe(outage);
    expect(resolve.mock.calls.map(([, turn]) => turn.harness)).toEqual([
      'opencode',
    ]);
  });

  it('fails as before on any other error the default’s walk meets, trying no subscription', async () => {
    const failure = new Error('connection terminated unexpectedly');
    const resolve = vi.fn(
      async (_ctx: ActionCtx, turn: { harness: string }) => {
        if (turn.harness === 'opencode') throw failure;
        return SUBSCRIPTION;
      },
    );
    await expect(
      resolveDefaultWorkflowServing(turnCtx, args, resolve),
    ).rejects.toBe(failure);
    expect(resolve).toHaveBeenCalledOnce();
  });
});
