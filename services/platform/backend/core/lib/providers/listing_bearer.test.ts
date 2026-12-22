// @vitest-environment node

/**
 * The key a provider's live model listing is fetched with: the organization's
 * active default api-key or env credential, resolved only when the provider
 * lists from its own endpoint, and never for a credential that is no bearer
 * (a subscription — a broker's resolution would spend a pool account).
 */

import {
  providerDefinitionSchema,
  type ProviderDefinition,
} from '@tale/shared/schemas/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionCtx } from '../ctx';
import { encryptSecret } from '../secret_box';
import { resolveListingBearer } from './listing_bearer';

const ORG = 'org_listing';

const GATEWAY: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'llm-gateway',
  displayName: 'LLM gateway',
  apiFormat: 'openai',
  baseUrl: 'https://gateway.example/v1',
  catalog: { source: 'models-endpoint' },
  auth: [{ method: 'api-key' }, { method: 'env' }],
});

const OPENROUTER: ProviderDefinition = providerDefinitionSchema.parse({
  name: 'openrouter',
  displayName: 'OpenRouter',
  apiFormat: 'openai',
  baseUrl: 'https://openrouter.ai/api/v1',
  catalog: { source: 'openrouter-api' },
  auth: [{ method: 'api-key' }],
});

function row(patch: Record<string, unknown>) {
  return {
    _id: 'cred-1',
    organizationId: ORG,
    providerSlug: 'llm-gateway',
    name: 'Gateway key',
    status: 'active',
    ...patch,
  };
}

/** A ctx whose default-credential read serves one row (or none). */
function ctxServing(credential: ReturnType<typeof row> | null) {
  const runQuery = vi.fn(() => Promise.resolve(credential));
  return { ctx: { runQuery } as unknown as ActionCtx, runQuery };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_SECRET_HEX', 'test-key-material');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

describe('resolveListingBearer', () => {
  it("lists a provider's own endpoint with the saved api key [PROV-R7]", async () => {
    const { ctx } = ctxServing(
      row({ authMethod: 'api-key', encryptedData: encryptSecret('sk-saved') }),
    );
    await expect(resolveListingBearer(ctx, ORG, GATEWAY)).resolves.toBe(
      'sk-saved',
    );
  });

  it('lists with the key an env credential reads from the deployment [PROV-R7]', async () => {
    vi.stubEnv('TALE_PROVIDER_KEY_LLM_GATEWAY', 'sk-env');
    const { ctx } = ctxServing(
      row({
        authMethod: 'env',
        envName: 'TALE_PROVIDER_KEY_LLM_GATEWAY',
      }),
    );
    await expect(resolveListingBearer(ctx, ORG, GATEWAY)).resolves.toBe(
      'sk-env',
    );
  });

  it('asks nothing for a provider that does not list from its own endpoint [PROV-R7]', async () => {
    const { ctx, runQuery } = ctxServing(
      row({ authMethod: 'api-key', encryptedData: encryptSecret('sk-saved') }),
    );
    await expect(
      resolveListingBearer(ctx, ORG, OPENROUTER),
    ).resolves.toBeUndefined();
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('lists anonymously, quietly, when the organization saved no key [PROV-R7]', async () => {
    const { ctx } = ctxServing(null);
    await expect(
      resolveListingBearer(ctx, ORG, GATEWAY),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['subscription-broker', 'subscription-key', 'device-login'])(
    'never resolves a %s default for a listing [PROV-R7]',
    async (authMethod) => {
      const { ctx, runQuery } = ctxServing(row({ authMethod }));
      await expect(
        resolveListingBearer(ctx, ORG, GATEWAY),
      ).resolves.toBeUndefined();
      // The row read decided it: a broker's resolution would select (and so
      // spend) one of its pool's accounts for a listing.
      expect(runQuery).toHaveBeenCalledTimes(1);
    },
  );

  it('does not use a disabled credential [PROV-R7]', async () => {
    const { ctx, runQuery } = ctxServing(
      row({
        authMethod: 'api-key',
        status: 'disabled',
        encryptedData: encryptSecret('sk-saved'),
      }),
    );
    await expect(
      resolveListingBearer(ctx, ORG, GATEWAY),
    ).resolves.toBeUndefined();
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it('lists anonymously and names the code, never the key, when the key cannot be read [PROV-R7]', async () => {
    const { ctx } = ctxServing(
      row({
        authMethod: 'env',
        envName: 'TALE_PROVIDER_KEY_LLM_GATEWAY',
      }),
    );
    // The environment variable the credential names is unset on this host.
    await expect(
      resolveListingBearer(ctx, ORG, GATEWAY),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('CREDENTIAL_ENV_UNSET');
    expect(logged).not.toContain('sk-');
  });
});
