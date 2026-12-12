import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '../../../../lib/shared/errors/app-error';
import type { ActionCtx } from '../../lib/ctx';
import { getProviderCatalog } from '../../lib/providers/catalog_fetch';
import type { Id } from '../../lib/rows';
import { resolveProviderCredential } from '../../provider_credentials/resolve_credential';
import {
  buildProviderProvision,
  gatewayProvisioningFailureStage,
  provisionSessionGatewayKey,
} from './gateway_provisioning';
import { isProviderHostRefusal } from './gateway_provisioning_error';
import {
  applyGatewayConfig,
  ensureModelPricingOverride,
  mintVirtualKey,
  provisionProviders,
  scheduleProviderPoolShrink,
} from './llm_gateway_admin';

vi.mock('./llm_gateway_admin', async (importOriginal) => {
  const original = await importOriginal<typeof import('./llm_gateway_admin')>();
  return {
    ...original,
    provisionProviders: vi.fn<typeof original.provisionProviders>(
      async (_organizationId, providers, options) => {
        for (const provider of providers)
          options?.onProviderKey?.(provider.name, `test-${provider.name}`);
        return [];
      },
    ),
    applyGatewayConfig: vi.fn(async () => {}),
    ensureModelPricingOverride: vi.fn(async () => {}),
    mintVirtualKey: vi.fn(async () => ({ key: 'sk-bf-t', keyId: 'vk-9' })),
    scheduleProviderPoolShrink: vi.fn(() => {}),
  };
});
vi.mock('../../provider_credentials/resolve_credential', () => ({
  resolveProviderCredential: vi.fn(),
}));
vi.mock('../../lib/providers/catalog_fetch', () => ({
  getProviderCatalog: vi.fn(async () => [
    {
      id: 'anthropic/claude-sonnet-5',
      pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 1500 },
    },
    // No published price: left to the gateway's own datasheet.
    { id: 'openai/gpt-5.5' },
  ]),
}));
// The org-aware connector resolution needs a live org-slug lookup; serve the
// SHIPPED connector set directly so the tests pin the real system YAMLs.
vi.mock('../../lib/providers/org_providers', () => ({
  resolveProvidersForOrgId: vi.fn(async () => {
    const { loadProviderDefinitions } =
      await import('../../lib/providers/load_system_config');
    return loadProviderDefinitions();
  }),
}));

const mockedResolve = vi.mocked(resolveProviderCredential);
const mockedCatalog = vi.mocked(getProviderCatalog);

/** Fake ActionCtx whose runQuery serves the credential-row read. */
function fakeCtx(row: { modelAllowlist?: string[] } | null = {}): ActionCtx {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only runQuery is exercised by this module
  return { runQuery: vi.fn(async () => row) } as unknown as ActionCtx;
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- opaque branded id in a unit test
const asCredId = (id: string) => id as Id<'providerCredentials'>;

function apiKeyResolution(secret = 'sk-live') {
  return {
    authMethod: 'api-key',
    credentialId: asCredId('cred-1'),
    name: 'Main key',
    secret,
  } as const;
}

// The provisioning entry fails closed on the gateway admin password; give
// every test a default so only the precondition test below removes it.
beforeEach(() => {
  vi.stubEnv('SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD', 'pw-test');
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('buildProviderProvision', () => {
  it('builds an api-key provision from the shipped connector + full catalog', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    const provision = await buildProviderProvision(fakeCtx(), {
      organizationId: 'org_1',
      providerSlug: 'openrouter',
    });
    expect(provision).toEqual({
      name: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiFormat: 'openai',
      apiKey: 'sk-live',
      models: ['anthropic/claude-sonnet-5', 'openai/gpt-5.5'],
      // Platform-side metadata for the Claude Code lane, never pushed as-is.
      harnessEndpoint: {
        baseUrl: 'https://openrouter.ai/api',
        apiFormat: 'anthropic',
      },
    });
  });

  it('uses an env credential secret the same way', async () => {
    mockedResolve.mockResolvedValue({
      authMethod: 'env',
      credentialId: asCredId('cred-2'),
      name: 'Env key',
      envName: 'TALE_PROVIDER_KEY_OPENROUTER',
      secret: 'from-env',
    });
    const provision = await buildProviderProvision(fakeCtx(), {
      organizationId: 'org_1',
      providerSlug: 'openrouter',
    });
    expect(provision?.apiKey).toBe('from-env');
  });

  it("prefers the credential's own model allowlist over the catalog", async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    const provision = await buildProviderProvision(
      fakeCtx({ modelAllowlist: ['anthropic/claude-fable-5'] }),
      { organizationId: 'org_1', providerSlug: 'openrouter' },
    );
    expect(provision?.models).toEqual(['anthropic/claude-fable-5']);
    expect(mockedCatalog).not.toHaveBeenCalled();
  });

  it('returns null for a device sign-in credential, which holds no key to serve [PCRED-R8]', async () => {
    mockedResolve.mockResolvedValue({
      authMethod: 'device-login',
      credentialId: asCredId('cred-4'),
      name: 'Device sign-in',
      harness: 'claude-code',
      targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
    });
    await expect(
      buildProviderProvision(fakeCtx(), {
        organizationId: 'org_1',
        providerSlug: 'anthropic',
      }),
    ).resolves.toBeNull();
  });

  it('returns null for a subscription-broker credential (never gateway-served)', async () => {
    mockedResolve.mockResolvedValue({
      authMethod: 'subscription-broker',
      credentialId: asCredId('cred-3'),
      name: 'Claude sub',
      token: 'tok',
      targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
      brokerTokenHash: 'synthetic-broker-account-hash',
    });
    await expect(
      buildProviderProvision(fakeCtx(), {
        organizationId: 'org_1',
        providerSlug: 'anthropic',
      }),
    ).resolves.toBeNull();
  });

  it('rejects an unknown provider slug', async () => {
    await expect(
      buildProviderProvision(fakeCtx(), {
        organizationId: 'org_1',
        providerSlug: 'not-a-provider',
      }),
    ).rejects.toThrow('no shipped or org-defined connector');
    expect(mockedResolve).not.toHaveBeenCalled();
  });
});

describe('provisionSessionGatewayKey', () => {
  const MODELS = [
    { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
    { providerSlug: 'openrouter', modelId: 'openai/gpt-5.5' },
  ];

  it('provisions each involved provider once, hardens config, mints, and hashes', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    const result = await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-1',
      allowedModels: MODELS,
      budgetCents: 500,
    });
    // One provision for the one unique provider, despite two models. A
    // sandbox session reuses nothing: every create lists the org's keys and
    // re-asserts the auth posture, and its key name carries no request id.
    expect(mockedResolve).toHaveBeenCalledTimes(1);
    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [expect.objectContaining({ name: 'openrouter', apiKey: 'sk-live' })],
      expect.objectContaining({ reuseRecent: false }),
    );
    expect(applyGatewayConfig).toHaveBeenCalledTimes(1);
    expect(applyGatewayConfig).toHaveBeenCalledWith({
      reuseRecent: false,
    });
    expect(mintVirtualKey).toHaveBeenCalledWith(
      {
        budgetCents: 500,
        allowedModels: MODELS,
        organizationId: 'org_1',
        sessionId: 'sess-1',
      },
      expect.objectContaining({ reuseRecent: false }),
    );
    expect(
      vi.mocked(mintVirtualKey).mock.calls[0]?.[1]?.provisionedKeys,
    ).toEqual({
      organizationId: 'org_1',
      keyIds: new Map([['openrouter', 'test-openrouter']]),
    });
    expect(result.token).toBe('sk-bf-t');
    expect(result.keyId).toBe('vk-9');
    expect(result.keyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('tells the gateway the catalog price of each allowed model that has one', async () => {
    // The gateway meters the key's budget from the cost it computes, and its
    // own datasheet cannot price an org's custom record — so the catalog
    // price rides along with the credential. An entry without a price is
    // left to the datasheet.
    mockedResolve.mockResolvedValue(apiKeyResolution());
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-1',
      allowedModels: MODELS,
      budgetCents: 500,
    });
    expect(ensureModelPricingOverride).toHaveBeenCalledTimes(1);
    expect(ensureModelPricingOverride).toHaveBeenCalledWith({
      gatewayProvider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-5',
      inputCentsPerMillion: 300,
      outputCentsPerMillion: 1500,
    });
  });

  it('pushes the catalog cache-hit and cache-write prices beside the pair', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    mockedCatalog.mockResolvedValue([
      {
        id: 'anthropic/claude-sonnet-5',
        pricing: {
          inputCentsPerMillion: 200,
          outputCentsPerMillion: 1000,
          cacheReadCentsPerMillion: 20,
          cacheWriteCentsPerMillion: 250,
        },
      },
    ] as never);
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-1',
      allowedModels: MODELS,
      budgetCents: 500,
    });
    expect(ensureModelPricingOverride).toHaveBeenCalledWith({
      gatewayProvider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-5',
      inputCentsPerMillion: 200,
      outputCentsPerMillion: 1000,
      cacheReadCentsPerMillion: 20,
      cacheWriteCentsPerMillion: 250,
    });
  });

  it('still mints when a STANDARD provider’s pricing push fails (the datasheet prices it)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockedResolve.mockResolvedValue(apiKeyResolution());
    vi.mocked(ensureModelPricingOverride).mockRejectedValueOnce(
      new Error('llm-gateway create pricing override failed (503)'),
    );
    const result = await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-1',
      allowedModels: MODELS,
      budgetCents: 500,
    });
    expect(result.keyId).toBe('vk-9');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'pricing for openrouter/anthropic/claude-sonnet-5 could not be pushed',
      ),
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it("refuses the session when a CUSTOM upstream's pricing push fails (it would bill at 0)", async () => {
    // deepseek is not a standard gateway provider: without the override its
    // per-model record has no price on the gateway's datasheet, so every
    // request would cost 0 — the key's cap never trips and the org ledger
    // stays empty. The turn must not run unmetered.
    mockedResolve.mockResolvedValue(apiKeyResolution('sk-ds'));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      {
        id: 'deepseek-v4-flash',
        pricing: { inputCentsPerMillion: 14, outputCentsPerMillion: 28 },
      },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    vi.mocked(ensureModelPricingOverride).mockRejectedValueOnce(
      new Error('llm-gateway create pricing override failed (503)'),
    );
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-ds',
        allowedModels: [
          { providerSlug: 'deepseek', modelId: 'deepseek-v4-flash' },
        ],
        budgetCents: 500,
      }),
    ).rejects.toThrow(/custom upstream bills at 0 without it/);
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it("provisions a custom provider under the org's per-model record so the mint can bind", async () => {
    // deepseek is NOT a standard gateway provider, so it routes per (org,
    // model) (`org_1__deepseek__deepseek-v4-flash`). The provision record
    // must carry that exact name, or the mint's key lookup 404s and fails
    // closed.
    mockedResolve.mockResolvedValue(apiKeyResolution('sk-ds'));
    // Only `id` is read by buildProviderProvision; the rest of the catalog
    // shape is irrelevant here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      {
        id: 'deepseek-v4-flash',
        pricing: { inputCentsPerMillion: 14, outputCentsPerMillion: 28 },
      },
      { id: 'deepseek-v4-pro' },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-ds',
      allowedModels: [
        { providerSlug: 'deepseek', modelId: 'deepseek-v4-flash' },
      ],
      budgetCents: 500,
    });
    // One credential resolve for the connector, one per-model gateway record.
    expect(mockedResolve).toHaveBeenCalledTimes(1);
    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [
        expect.objectContaining({
          name: 'org_1__deepseek__deepseek-v4-flash',
          models: ['deepseek-v4-flash'],
          apiKey: 'sk-ds',
        }),
      ],
      expect.objectContaining({ reuseRecent: false }),
    );
    // The price is scoped to that same per-model record, matched on the
    // wire model id (the ref with the record prefix stripped).
    expect(ensureModelPricingOverride).toHaveBeenCalledWith({
      gatewayProvider: 'org_1__deepseek__deepseek-v4-flash',
      modelId: 'deepseek-v4-flash',
      inputCentsPerMillion: 14,
      outputCentsPerMillion: 28,
    });
  });

  it("routes the Claude Code lane to the connector's native Anthropic endpoint under a distinct record", async () => {
    // deepseek declares a harnessEndpoint (api.deepseek.com/anthropic). An
    // anthropic-wire harness (Claude Code) rides it: a distinct `__anthropic`
    // record whose upstream is that endpoint, kept apart from the OpenAI record
    // other harnesses use for the same model — the gateway then forwards
    // Anthropic through instead of down-converting to OpenAI.
    mockedResolve.mockResolvedValue(apiKeyResolution('sk-ds'));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      {
        id: 'deepseek-v4-flash',
        pricing: { inputCentsPerMillion: 14, outputCentsPerMillion: 28 },
      },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-cc',
      allowedModels: [
        {
          providerSlug: 'deepseek',
          modelId: 'deepseek-v4-flash',
          anthropicHarnessLane: true,
        },
      ],
      budgetCents: 500,
    });
    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [
        expect.objectContaining({
          name: 'org_1__deepseek__deepseek-v4-flash__anthropic',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiFormat: 'anthropic',
          models: ['deepseek-v4-flash'],
          apiKey: 'sk-ds',
        }),
      ],
      expect.objectContaining({ reuseRecent: false }),
    );
    // Pricing scoped to that SAME distinct record, else its turns bill 0.
    expect(ensureModelPricingOverride).toHaveBeenCalledWith({
      gatewayProvider: 'org_1__deepseek__deepseek-v4-flash__anthropic',
      modelId: 'deepseek-v4-flash',
      inputCentsPerMillion: 14,
      outputCentsPerMillion: 28,
    });
  });

  it("routes a STANDARD connector's Claude Code lane to its Anthropic door under an org-scoped record", async () => {
    // openrouter is a gateway-standard connector (the gateway implements it,
    // OpenAI wire only) that declares a harnessEndpoint (openrouter.ai/api,
    // the Anthropic Messages door). Claude Code rides that door on a custom
    // `__anthropic` record of its own — the shared `openrouter` record every
    // other harness uses is untouched — priced like any custom record.
    mockedResolve.mockResolvedValue(apiKeyResolution());
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      {
        id: 'anthropic/claude-sonnet-5',
        pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 1500 },
      },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-or',
      allowedModels: [
        {
          providerSlug: 'openrouter',
          modelId: 'anthropic/claude-sonnet-5',
          anthropicHarnessLane: true,
        },
      ],
      budgetCents: 500,
    });
    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [
        expect.objectContaining({
          name: 'org_1__openrouter__anthropic_claude-sonnet-5__anthropic',
          baseUrl: 'https://openrouter.ai/api',
          apiFormat: 'anthropic',
          models: ['anthropic/claude-sonnet-5'],
          apiKey: 'sk-live',
        }),
      ],
      expect.objectContaining({ reuseRecent: false }),
    );
    expect(ensureModelPricingOverride).toHaveBeenCalledWith({
      gatewayProvider:
        'org_1__openrouter__anthropic_claude-sonnet-5__anthropic',
      modelId: 'anthropic/claude-sonnet-5',
      inputCentsPerMillion: 300,
      outputCentsPerMillion: 1500,
    });
  });

  it("refuses the session when a STANDARD connector's Claude Code lane cannot be priced (its record is custom)", async () => {
    // The `__anthropic` record is not on the gateway's datasheet, so the
    // standard connector's warn-and-continue posture does not apply here.
    mockedResolve.mockResolvedValue(apiKeyResolution());
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      {
        id: 'anthropic/claude-sonnet-5',
        pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 1500 },
      },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    vi.mocked(ensureModelPricingOverride).mockRejectedValueOnce(
      new Error('llm-gateway create pricing override failed (503)'),
    );
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-or',
        allowedModels: [
          {
            providerSlug: 'openrouter',
            modelId: 'anthropic/claude-sonnet-5',
            anthropicHarnessLane: true,
          },
        ],
        budgetCents: 500,
      }),
    ).rejects.toThrow(
      'Provider "openrouter" cannot serve this session: the price of anthropic/claude-sonnet-5 could not be pushed',
    );
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it('keeps two orgs sharing a custom connector name on separate gateway records', async () => {
    // A custom connector is an org-defined file; two orgs may both ship an
    // `internal.yml`-style connector under one name (here the shipped
    // `deepseek` stands in) with different endpoints or wire formats. One
    // shared record let the last org to provision rewrite base_url for
    // both — org A's inference, carrying A's key, went to B's endpoint.
    mockedResolve.mockResolvedValue(apiKeyResolution('sk-shared-name'));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      { id: 'deepseek-v4-flash' },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    const models = [{ providerSlug: 'deepseek', modelId: 'deepseek-v4-flash' }];
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_a',
      sessionId: 'sess-a',
      allowedModels: models,
      budgetCents: 100,
    });
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_b',
      sessionId: 'sess-b',
      allowedModels: models,
      budgetCents: 100,
    });
    const names = vi
      .mocked(provisionProviders)
      .mock.calls.map(([org, provisions]) => [org, provisions[0]?.name]);
    expect(names).toEqual([
      ['org_a', 'org_a__deepseek__deepseek-v4-flash'],
      ['org_b', 'org_b__deepseek__deepseek-v4-flash'],
    ]);
  });

  it('refuses to mint when a needed credential is disabled (no stale-key fallback)', async () => {
    // The gateway still holds the org's upstream key from the last
    // successful provision. Continuing past the failed resolve used to bind
    // a fresh virtual key to that stale secret — a credential the admin just
    // disabled kept serving sandbox turns.
    mockedResolve.mockRejectedValueOnce(
      new AppError({
        code: 'CREDENTIAL_DISABLED',
        message: 'Credential "Main key" is disabled',
      }),
    );
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-2',
        allowedModels: [
          { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
        ],
        budgetCents: 100,
      }),
    ).rejects.toThrow(
      'Provider "openrouter" cannot serve this session: Credential "Main key" is disabled',
    );
    expect(provisionProviders).not.toHaveBeenCalled();
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it('refuses to mint when a needed provider has no default credential left', async () => {
    // Deleting the default credential leaves the provider unresolvable; the
    // vision provider's failure fails the session exactly like the serving
    // provider's — every model on the key must be backed by a live credential.
    mockedResolve.mockResolvedValueOnce(apiKeyResolution('sk-a'));
    mockedResolve.mockRejectedValueOnce(
      new AppError({
        code: 'CREDENTIAL_NONE_CONFIGURED',
        message: 'No default credential is configured for provider "anthropic"',
      }),
    );
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-2b',
        allowedModels: [
          { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
          { providerSlug: 'anthropic', modelId: 'claude-fable-5' },
        ],
        budgetCents: 100,
      }),
    ).rejects.toThrow(
      'Provider "anthropic" cannot serve this session: No default credential is configured for provider "anthropic"',
    );
    expect(provisionProviders).not.toHaveBeenCalled();
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it('fails closed before any credential resolve or gateway call when the admin password is unset', async () => {
    // An anonymous management plane on the sandbox network would let sandboxed
    // code mint its own keys — refuse the whole session up front, once.
    vi.stubEnv('SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD', undefined);
    vi.stubEnv('LLM_GATEWAY_ADMIN_PASSWORD', undefined);
    mockedResolve.mockResolvedValue(apiKeyResolution());
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-5',
        allowedModels: MODELS,
        budgetCents: 100,
      }),
    ).rejects.toThrow('SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD is not set');
    expect(mockedResolve).not.toHaveBeenCalled();
    expect(provisionProviders).not.toHaveBeenCalled();
    expect(applyGatewayConfig).not.toHaveBeenCalled();
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it("refuses to mint when a needed provider's gateway push failed (no stale-key mint)", async () => {
    // provisionProviders never throws — it returns what did not land. The
    // gateway still holds the org's key from the last successful push under
    // the same stable name, so a mint here would bind the session to that
    // pre-rotation secret: opaque upstream 401s after a key rotation, or
    // spend on a credential the admin revoked.
    mockedResolve.mockResolvedValue(apiKeyResolution());
    vi.mocked(provisionProviders).mockResolvedValueOnce([
      {
        name: 'openrouter',
        error: new Error(
          'llm-gateway update key for openrouter/org org_1 failed (503): upstream unavailable',
        ),
      },
    ]);
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-2c',
        allowedModels: MODELS,
        budgetCents: 100,
      }),
    ).rejects.toThrow(
      'Provider "openrouter" cannot serve this session: its credential could not be pushed to the sandbox LLM gateway (llm-gateway update key for openrouter/org org_1 failed (503): upstream unavailable)',
    );
    expect(applyGatewayConfig).not.toHaveBeenCalled();
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it('names the provider host refusal over an earlier transient failure', async () => {
    // provisionProviders reports every record that did not land; a refusal
    // by the provider host policy is the one a retry cannot change, so it is
    // the one the start reports, wherever it sits in the list.
    mockedResolve.mockResolvedValue(apiKeyResolution());
    vi.mocked(provisionProviders).mockResolvedValueOnce([
      {
        name: 'openrouter',
        error: new Error('llm-gateway update key failed (503)'),
      },
      {
        name: 'openrouter',
        error: new AppError({
          code: 'PRIVATE_HOST_BLOCKED',
          message:
            'Provider host "relay" resolves to a private/loopback address. Set TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1 in the platform process env to enable self-hosted backends.',
        }),
      },
    ]);
    const refusal = await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-2e',
      allowedModels: MODELS,
      budgetCents: 100,
    }).catch((error: unknown) => error);
    expect(isProviderHostRefusal(refusal)).toBe(true);
    expect(String(refusal)).toContain('TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1');
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it("names the CONNECTOR, not the per-model record, when a custom provider's push failed", async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution('sk-ds'));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    mockedCatalog.mockResolvedValue([
      { id: 'deepseek-v4-flash' },
    ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
    vi.mocked(provisionProviders).mockResolvedValueOnce([
      {
        name: 'org_1__deepseek__deepseek-v4-flash',
        error: new Error('llm-gateway create key failed (500)'),
      },
    ]);
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-2d',
        allowedModels: [
          { providerSlug: 'deepseek', modelId: 'deepseek-v4-flash' },
        ],
        budgetCents: 100,
      }),
    ).rejects.toThrow(/^Provider "deepseek" cannot serve this session/);
    expect(mintVirtualKey).not.toHaveBeenCalled();
  });

  it('propagates an auth-posture failure (fail-closed, never mints)', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    vi.mocked(applyGatewayConfig).mockRejectedValueOnce(
      new Error('config PUT failed'),
    );
    await expect(
      provisionSessionGatewayKey(fakeCtx(), {
        organizationId: 'org_1',
        sessionId: 'sess-3',
        allowedModels: MODELS,
        budgetCents: 100,
      }),
    ).rejects.toThrow('config PUT failed');
    expect(mintVirtualKey).not.toHaveBeenCalled();
    expect(scheduleProviderPoolShrink).not.toHaveBeenCalled();
  });

  it('schedules the resize of the records no session provisions once the posture is applied', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    const result = await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-4',
      allowedModels: MODELS,
      budgetCents: 100,
    });
    expect(result.keyId).toBe('vk-9');
    expect(scheduleProviderPoolShrink).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(applyGatewayConfig).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(scheduleProviderPoolShrink).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('passes an explicit credential selection through to resolution', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-4',
      allowedModels: [
        { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
      ],
      credentialIds: { openrouter: asCredId('cred-42') },
      budgetCents: 100,
    });
    expect(mockedResolve).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      providerSlug: 'openrouter',
      credentialId: 'cred-42',
    });
  });
});

/** A subscription credential: its forced harness authenticates directly, so
 * the gateway has nothing to serve it with. */
const SUBSCRIPTION_RESOLUTION = {
  authMethod: 'subscription-broker',
  credentialId: asCredId('cred-3'),
  name: 'Claude sub',
  token: 'tok',
  targetEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
  brokerTokenHash: 'synthetic-broker-account-hash',
} as const;

/** What a call threw — failing the test when it did not throw. */
async function refusalOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => {
      throw new Error('expected the provisioning to refuse');
    },
    (error: unknown) => error,
  );
}

describe('provisionSessionGatewayKey — request-scoped keys', () => {
  const MODEL = [
    { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
  ];
  const REQUEST = {
    organizationId: 'org_1',
    sessionId: 'model-api:key-1',
    allowedModels: MODEL,
    budgetCents: 4,
    requestScoped: true,
  };

  it('reuses what the process verified moments ago and names the key after its request', async () => {
    mockedResolve.mockResolvedValue(apiKeyResolution());

    await provisionSessionGatewayKey(fakeCtx(), {
      ...REQUEST,
      requestId: 'req-1',
    });

    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [expect.objectContaining({ name: 'openrouter', apiKey: 'sk-live' })],
      expect.objectContaining({ reuseRecent: true }),
    );
    expect(applyGatewayConfig).toHaveBeenCalledWith({
      reuseRecent: true,
    });
    expect(mintVirtualKey).toHaveBeenCalledWith(
      {
        budgetCents: 4,
        allowedModels: MODEL,
        organizationId: 'org_1',
        sessionId: 'model-api:key-1',
        requestId: 'req-1',
      },
      expect.objectContaining({ reuseRecent: true }),
    );
  });

  it('resolves the credential on every request, so one disabled since the last refuses at once', async () => {
    mockedResolve.mockResolvedValueOnce(apiKeyResolution());
    mockedResolve.mockRejectedValueOnce(
      new AppError({
        code: 'CREDENTIAL_DISABLED',
        message: 'Credential "Main key" is disabled',
      }),
    );

    await provisionSessionGatewayKey(fakeCtx(), {
      ...REQUEST,
      requestId: 'req-1',
    });
    const refusal = await refusalOf(
      provisionSessionGatewayKey(fakeCtx(), { ...REQUEST, requestId: 'req-2' }),
    );

    expect(mockedResolve).toHaveBeenCalledTimes(2);
    expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
    expect(mintVirtualKey).toHaveBeenCalledTimes(1);
  });

  it('refuses a provider whose credential the gateway cannot serve, where a sandbox session goes on as before', async () => {
    // The gateway may still hold the org's key from the api-key credential
    // this provider used before, and the process may remember its id: a
    // request-scoped mint must never bind a record it did not provision.
    mockedResolve.mockResolvedValue(SUBSCRIPTION_RESOLUTION);
    const models = [{ providerSlug: 'anthropic', modelId: 'claude-fable-5' }];

    const refusal = await refusalOf(
      provisionSessionGatewayKey(fakeCtx(), {
        ...REQUEST,
        allowedModels: models,
        requestId: 'req-1',
      }),
    );

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(
      'Provider "anthropic" cannot serve this session: its credential cannot be served through the sandbox LLM gateway (a subscription runs only in its vendor\'s harness, and a per-credential endpoint is not provisioned into the gateway)',
    );
    expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
    expect(provisionProviders).not.toHaveBeenCalled();
    expect(mintVirtualKey).not.toHaveBeenCalled();

    // A sandbox session keeps its path: nothing to push, the mint decides.
    await provisionSessionGatewayKey(fakeCtx(), {
      organizationId: 'org_1',
      sessionId: 'sess-sub',
      allowedModels: models,
      budgetCents: 4,
    });
    expect(provisionProviders).toHaveBeenCalledWith(
      'org_1',
      [],
      expect.objectContaining({
        reuseRecent: false,
      }),
    );
    expect(mintVirtualKey).toHaveBeenCalledTimes(1);
  });
});

describe('gatewayProvisioningFailureStage', () => {
  const ARGS = {
    organizationId: 'org_1',
    sessionId: 'sess-f',
    allowedModels: [
      { providerSlug: 'openrouter', modelId: 'anthropic/claude-sonnet-5' },
    ],
    budgetCents: 100,
  };

  describe('credential — the credential could not be resolved or used', () => {
    it('a disabled or deleted credential, keeping its message and cause', async () => {
      const cause = new AppError({
        code: 'CREDENTIAL_DISABLED',
        message: 'Credential "Main key" is disabled',
      });
      mockedResolve.mockRejectedValueOnce(cause);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
      expect((refusal as Error).message).toBe(
        'Provider "openrouter" cannot serve this session: Credential "Main key" is disabled',
      );
      expect((refusal as Error).cause).toBe(cause);
    });

    it('an unknown provider', async () => {
      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), {
          ...ARGS,
          allowedModels: [{ providerSlug: 'not-a-provider', modelId: 'm' }],
        }),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
      expect((refusal as Error).message).toMatch(
        /^Provider "not-a-provider" cannot serve this session: Unknown provider/,
      );
    });

    it('a secret that could not be read', async () => {
      const cause = new Error('the credential secret could not be decrypted');
      mockedResolve.mockRejectedValueOnce(cause);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
      expect((refusal as Error).cause).toBe(cause);
    });

    it('a subscription-only credential behind a request-scoped key', async () => {
      mockedResolve.mockResolvedValue(SUBSCRIPTION_RESOLUTION);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), {
          ...ARGS,
          allowedModels: [
            { providerSlug: 'anthropic', modelId: 'claude-fable-5' },
          ],
          requestScoped: true,
        }),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('credential');
    });
  });

  describe('gateway — everything after the credential resolved', () => {
    it('the credential push, keeping its message and cause', async () => {
      mockedResolve.mockResolvedValue(apiKeyResolution());
      const cause = new Error('llm-gateway create key failed (503)');
      vi.mocked(provisionProviders).mockResolvedValueOnce([
        { name: 'openrouter', error: cause },
      ]);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('gateway');
      expect((refusal as Error).message).toBe(
        'Provider "openrouter" cannot serve this session: its credential could not be pushed to the sandbox LLM gateway (llm-gateway create key failed (503))',
      );
      expect((refusal as Error).cause).toBe(cause);
    });

    it('the auth-posture apply, whose own error comes through as it was', async () => {
      mockedResolve.mockResolvedValue(apiKeyResolution());
      const failure = new Error('llm-gateway get config failed (502)');
      vi.mocked(applyGatewayConfig).mockRejectedValueOnce(failure);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(refusal).toBe(failure);
      expect(gatewayProvisioningFailureStage(refusal)).toBe('gateway');
    });

    it("a custom record's price the gateway would not take", async () => {
      mockedResolve.mockResolvedValue(apiKeyResolution('sk-ds'));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      mockedCatalog.mockResolvedValue([
        {
          id: 'deepseek-v4-flash',
          pricing: { inputCentsPerMillion: 14, outputCentsPerMillion: 28 },
        },
      ] as unknown as Awaited<ReturnType<typeof getProviderCatalog>>);
      const cause = new Error('llm-gateway create pricing override failed');
      vi.mocked(ensureModelPricingOverride).mockRejectedValueOnce(cause);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), {
          ...ARGS,
          allowedModels: [
            { providerSlug: 'deepseek', modelId: 'deepseek-v4-flash' },
          ],
        }),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('gateway');
      expect((refusal as Error).message).toMatch(
        /the price of deepseek-v4-flash could not be pushed/,
      );
      expect((refusal as Error).cause).toBe(cause);
    });

    it('the mint', async () => {
      mockedResolve.mockResolvedValue(apiKeyResolution());
      const failure = new Error('llm-gateway mint key failed (500)');
      vi.mocked(mintVirtualKey).mockRejectedValueOnce(failure);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(refusal).toBe(failure);
      expect(gatewayProvisioningFailureStage(refusal)).toBe('gateway');
    });

    it('a deployment without the admin password', async () => {
      vi.stubEnv('SANDBOX_LLM_GATEWAY_ADMIN_PASSWORD', undefined);
      vi.stubEnv('LLM_GATEWAY_ADMIN_PASSWORD', undefined);

      const refusal = await refusalOf(
        provisionSessionGatewayKey(fakeCtx(), ARGS),
      );

      expect(gatewayProvisioningFailureStage(refusal)).toBe('gateway');
    });

    it('anything else, including a foreign error that claims a stage', () => {
      expect(gatewayProvisioningFailureStage(new Error('boom'))).toBe(
        'gateway',
      );
      expect(gatewayProvisioningFailureStage('boom')).toBe('gateway');
      expect(gatewayProvisioningFailureStage(undefined)).toBe('gateway');
      expect(
        gatewayProvisioningFailureStage(
          Object.assign(new Error('not ours'), { stage: 'credential' }),
        ),
      ).toBe('gateway');
    });
  });
});
