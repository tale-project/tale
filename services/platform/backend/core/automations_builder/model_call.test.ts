// @vitest-environment node

/**
 * The direct model call, up to the wire: the request and the reply are
 * `chat_wire`'s and the connection is `safeFetch`'s, each proven in its own
 * suite. What is this module's is how long one request may take.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionCtx } from '../lib/ctx';

const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));

vi.mock('../../../lib/net/safe-fetch', async (original) => ({
  ...(await original<object>()),
  safeFetch,
}));
vi.mock('../lib/providers/org_providers', () => ({
  resolveProvidersForOrgId: () =>
    Promise.resolve([
      {
        name: 'own-server',
        apiFormat: 'openai',
        baseUrl: 'https://models.example.test/v1',
      },
    ]),
}));
vi.mock('../lib/providers/catalog_fetch', () => ({
  getProviderCatalog: () => Promise.resolve([]),
}));
vi.mock('../provider_credentials/resolve_credential', () => ({
  resolveProviderCredential: () =>
    Promise.resolve({ authMethod: 'api-key', secret: 'key' }),
}));

import { createBuilderModel, type BuilderModelArgs } from './model_call';

const ctx = {} as unknown as ActionCtx;

/** The limit a call was sent with. */
async function limitOf(args: Partial<BuilderModelArgs>): Promise<unknown> {
  await createBuilderModel(ctx, {
    organizationId: 'org',
    target: { providerSlug: 'own-server', modelId: 'vendor/model-1' },
    ...args,
  })({
    messages: [{ role: 'user', content: 'hello' }],
    temperature: 0,
    turn: 1,
  });
  return safeFetch.mock.calls[0]?.[1]?.timeoutMs;
}

beforeEach(() => {
  safeFetch.mockReset().mockResolvedValue({
    status: 200,
    body: JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'hi' } }],
    }),
  });
});

describe('createBuilderModel', () => {
  it('gives a request three minutes', async () => {
    expect(await limitOf({})).toBe(180_000);
  });

  it('gives it as long as its caller allows', async () => {
    expect(await limitOf({ requestTimeoutMs: 600_000 })).toBe(600_000);
  });
});
