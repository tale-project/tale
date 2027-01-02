// @vitest-environment node

/**
 * The direct model call, up to the wire: the request and the reply are
 * `chat_wire`'s and the connection is `safeFetch`'s, each proven in its own
 * suite. What is this module's is how long one request may take, and what
 * a caller learns when the provider refuses it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { runFailureCodeOf } from '../automations/failure';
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

const call = (args: Partial<BuilderModelArgs> = {}) =>
  createBuilderModel(ctx, {
    organizationId: 'org',
    target: { providerSlug: 'own-server', modelId: 'vendor/model-1' },
    ...args,
  })({
    messages: [{ role: 'user', content: 'hello' }],
    temperature: 0,
    turn: 1,
  });

/** The limit a call was sent with. */
async function limitOf(args: Partial<BuilderModelArgs>): Promise<unknown> {
  await call(args);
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

  // oMLX's answer to a prompt it has no memory for beside what it is serving:
  // a `400` at once, or, when a blank sent as a sign of life has already taken
  // the `200`, the same body behind that blank. The request passes later.
  const NO_ROOM =
    '{"error": {"message": "Prefill context too large for available memory (pre-chunk guard at 3072 tokens)", "type": "invalid_request_error", "param": null, "code": "prefill_memory_exceeded", "omlx_code": "prefill_memory_exceeded", "estimated_bytes": 21474836480, "limit_bytes": 17179869184}, "type": "error"}';

  it.each([
    ['behind its 200', 200, ` ${NO_ROOM}`],
    ['as a 400', 400, NO_ROOM],
  ])(
    'passes on why a server without room refused %s, as the provider’s failure',
    async (_, status, body) => {
      safeFetch.mockResolvedValue({ status, body });
      const failure: unknown = await call().catch((error: unknown) => error);
      expect(failure).toMatchObject({
        message: expect.stringContaining(
          'Prefill context too large for available memory (pre-chunk guard at 3072 tokens)',
        ),
      });
      expect(runFailureCodeOf(failure)).toBe('provider_error');
    },
  );
});
