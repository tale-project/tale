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

const { getProviderCatalog, resolveConnectors, loadHarnesses, listingBearer } =
  vi.hoisted(() => ({
    getProviderCatalog: vi.fn(),
    resolveConnectors: vi.fn(),
    loadHarnesses: vi.fn(),
    listingBearer: vi.fn(),
  }));

vi.mock('./catalog_fetch', () => ({ getProviderCatalog }));
vi.mock('./listing_bearer', () => ({ resolveListingBearer: listingBearer }));
vi.mock('./org_providers', () => ({
  resolveProvidersForOrgId: resolveConnectors,
}));
vi.mock('./load_system_config', () => ({ loadHarnesses }));

import {
  resolveWorkflowAgentServing,
  walkDirectServing,
} from './agent_serving';
import { CatalogListingError } from './catalog_errors';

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
    {
      method: 'device-login',
      targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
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
  listingBearer.mockResolvedValue(undefined);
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

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'claude-code',
      }),
    ).rejects.toThrow(/the catalog for "anthropic" was unreachable/);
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
/** An organization's own gateway: it lists its models from its own `/models`
 * endpoint, and a hosted one refuses that listing without a key. */
const GATEWAY: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'llm-gateway',
  displayName: 'LLM gateway',
  apiFormat: 'openai',
  baseUrl: 'https://gateway.example/v1',
  catalog: { source: 'models-endpoint' },
  auth: [{ method: 'api-key' }],
});

describe('a provider that lists its models from its own endpoint [PROV-R7]', () => {
  const TURN = {
    organizationId: ORG,
    model: 'openai/gpt-6-luna',
    modelProvider: 'llm-gateway',
    harness: 'claude-code',
  };

  /** The gateway answers a listing only to the key it was given. */
  function gatewayAnswering(key: string) {
    resolveConnectors.mockResolvedValue([GATEWAY]);
    credentials = { 'llm-gateway': DIRECT };
    getProviderCatalog.mockImplementation(
      (_provider: unknown, options?: { bearerToken?: string }) =>
        options?.bearerToken === key
          ? Promise.resolve([{ id: 'openai/gpt-6-luna', tags: ['chat'] }])
          : Promise.reject(
              new CatalogListingError(
                options?.bearerToken === undefined
                  ? 'PROVIDER_CATALOG_KEY_REQUIRED'
                  : 'PROVIDER_CATALOG_KEY_REFUSED',
                'catalog fetch returned HTTP 401',
              ),
            ),
    );
  }

  it("starts a pinned run on a gateway that lists only to the organization's key [PROV-R7]", async () => {
    gatewayAnswering('sk-org');
    listingBearer.mockResolvedValue('sk-org');

    await expect(resolveWorkflowAgentServing(ctx, TURN)).resolves.toMatchObject(
      {
        lane: 'gateway',
        providerSlug: 'llm-gateway',
        modelId: 'openai/gpt-6-luna',
      },
    );
    expect(listingBearer).toHaveBeenCalledWith(ctx, ORG, GATEWAY);
    expect(getProviderCatalog).toHaveBeenCalledWith(
      GATEWAY,
      expect.objectContaining({ bearerToken: 'sk-org' }),
    );
  });

  it("finds the model on the unpinned walk with the organization's key [PROV-R7]", async () => {
    gatewayAnswering('sk-org');
    listingBearer.mockResolvedValue('sk-org');

    await expect(
      walkDirectServing(ctx, ORG, 'openai/gpt-6-luna', [GATEWAY]),
    ).resolves.toMatchObject({
      target: { providerSlug: 'llm-gateway', modelId: 'openai/gpt-6-luna' },
      unreachable: [],
      keyRefused: [],
    });
  });

  it('says the gateway needs a working key, not that it was unreachable [PROV-R7]', async () => {
    gatewayAnswering('sk-current');
    listingBearer.mockResolvedValue('sk-revoked');

    const refusal = await resolveWorkflowAgentServing(ctx, TURN).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(refusal).toContain(
      'the catalog for "llm-gateway" answered that it needs a working key',
    );
    expect(refusal).toContain('Settings → AI providers');
    expect(refusal).not.toContain('was unreachable');
    await expect(
      walkDirectServing(ctx, ORG, 'openai/gpt-6-luna', [GATEWAY]),
    ).resolves.toMatchObject({
      target: null,
      unreachable: ['llm-gateway'],
      keyRefused: ['llm-gateway'],
    });
  });

  it('still says unreachable when the gateway does not answer at all [PROV-R7]', async () => {
    resolveConnectors.mockResolvedValue([GATEWAY]);
    credentials = { 'llm-gateway': DIRECT };
    listingBearer.mockResolvedValue('sk-org');
    getProviderCatalog.mockRejectedValue(new Error('catalog fetch timed out'));

    await expect(resolveWorkflowAgentServing(ctx, TURN)).rejects.toThrow(
      /\(the catalog for "llm-gateway" was unreachable\)/,
    );
  });
});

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

/**
 * A device sign-in serves the SAME subscription lane as a pasted key: the
 * sandbox harness it is bound to, the vendor's API base, and no gateway key.
 * The one difference the hosts read is `deviceLogin` — the harness whose
 * device holds the sign-in — which is set only for this credential.
 */
describe('device sign-in serves the subscription lane [PCRED-R8]', () => {
  const DEVICE = { status: 'active', authMethod: 'device-login' };

  it('serves an unpinned turn on the subscription lane, naming the device harness [PCRED-R8]', async () => {
    credentials = { anthropic: DEVICE };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      providerSlug: 'anthropic',
      modelId: 'claude-fable-5',
      apiBaseUrl: 'https://api.anthropic.com',
      deviceLogin: 'claude-code',
    });
  });

  it('serves a pinned turn the same way, naming the device harness [PCRED-R8]', async () => {
    credentials = { anthropic: DEVICE };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      modelProvider: 'anthropic',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({
      lane: 'subscription',
      deviceLogin: 'claude-code',
    });
  });

  it('leaves deviceLogin unset for a static or brokered subscription [PCRED-R8]', async () => {
    credentials = { anthropic: BROKER };

    const serving = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });

    expect(serving).toMatchObject({ lane: 'subscription' });
    expect(serving).not.toHaveProperty('deviceLogin');
  });

  it('refuses a harness other than the one the device sign-in is bound to, naming it [PCRED-R8]', async () => {
    credentials = { anthropic: DEVICE };

    await expect(
      resolveWorkflowAgentServing(ctx, {
        organizationId: ORG,
        model: 'claude-fable-5',
        harness: 'codex',
      }),
    ).rejects.toThrow(/"anthropic".*claude-code/s);
  });

  it('reads images on a device sign-in only through a vision model [PCRED-R8]', async () => {
    credentials = { anthropic: DEVICE };
    getProviderCatalog.mockResolvedValue([
      { id: 'claude-fable-5', tags: ['chat'], supportsVision: true },
    ]);
    const readable = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-fable-5',
      harness: 'claude-code',
    });
    expect(readable).toMatchObject({ vision: { readable: true } });

    getProviderCatalog.mockResolvedValue([
      { id: 'claude-text-only', tags: ['chat'], supportsVision: false },
    ]);
    const blind = await resolveWorkflowAgentServing(ctx, {
      organizationId: ORG,
      model: 'claude-text-only',
      harness: 'claude-code',
    });
    expect(blind).toMatchObject({
      vision: { readable: false, reason: expect.stringContaining('text-only') },
    });
  });

  it('never serves a device sign-in through the gateway lane [PCRED-R8]', async () => {
    credentials = { anthropic: DEVICE };

    const direct = await walkDirectServing(ctx, ORG, 'claude-fable-5', [
      ANTHROPIC,
    ]);
    expect(direct.target).toBeNull();
  });
});
