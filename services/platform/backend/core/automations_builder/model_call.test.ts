// @vitest-environment node

/**
 * A direct model call can carry pictures: a user turn's `images` reach the
 * provider as the image blocks its wire spells, on every connector the call
 * can speak to — an Anthropic one, an OpenAI-compatible one, and OpenAI's own
 * modern dialect — and a turn without pictures keeps its plain string body.
 * Driven against a stubbed network: nothing leaves the process.
 */

import { providerDefinitionSchema } from '@tale/shared/schemas/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSafeFetchResolverForTests } from '../../../lib/net/safe-fetch';
import type { ActionCtx } from '../lib/ctx';
import { resolveProvidersForOrgId } from '../lib/providers/org_providers';
import { resolveProviderCredential } from '../provider_credentials/resolve_credential';
import { createBuilderModel } from './model_call';

vi.mock('../lib/providers/org_providers', () => ({
  resolveProvidersForOrgId: vi.fn(),
}));
vi.mock('../lib/providers/servable_catalog', () => ({
  // No catalog entry: whether a model reasons is then unknown, as for a
  // free-typed id.
  getOrgProviderCatalog: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../provider_credentials/resolve_credential', () => ({
  resolveProviderCredential: vi.fn(),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the call reads its connector and credential through the mocked modules
const ctx = {} as unknown as ActionCtx;

const IMAGE = { mediaType: 'image/png', dataBase64: 'aWJt' };

const CONNECTORS = [
  providerDefinitionSchema.parse({
    name: 'claude-like',
    displayName: 'Claude-like',
    apiFormat: 'anthropic',
    baseUrl: 'https://claude-like.example.com',
    catalog: { source: 'none' },
    embedding: 'unknown',
    auth: [{ method: 'api-key' }],
  }),
  providerDefinitionSchema.parse({
    name: 'gpt-like',
    displayName: 'GPT-like',
    apiFormat: 'openai',
    baseUrl: 'https://gpt-like.example.com/v1',
    catalog: { source: 'none' },
    embedding: 'unknown',
    auth: [{ method: 'api-key' }],
  }),
  providerDefinitionSchema.parse({
    name: 'modern-gpt',
    displayName: 'Modern GPT',
    apiFormat: 'openai',
    wireDialect: 'openai-modern',
    baseUrl: 'https://modern-gpt.example.com/v1',
    catalog: { source: 'none' },
    embedding: 'unknown',
    auth: [{ method: 'api-key' }],
  }),
];

interface Seen {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** Stub the network: every request is recorded and answered the way the
 * connector's own API would. */
function stubProviders(): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : String(input);
      const body: unknown =
        typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      seen.push({
        url,
        body: typeof body === 'object' && body !== null ? { ...body } : {},
      });
      return url.includes('/messages')
        ? Response.json({
            content: [{ type: 'text', text: 'A diagram.' }],
            usage: { input_tokens: 1200, output_tokens: 8 },
          })
        : Response.json({
            choices: [{ message: { content: 'A diagram.' } }],
            usage: { prompt_tokens: 1200, completion_tokens: 8 },
          });
    }),
  );
  return seen;
}

beforeEach(() => {
  setSafeFetchResolverForTests(() =>
    Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
  );
  vi.mocked(resolveProvidersForOrgId).mockResolvedValue(CONNECTORS);
  vi.mocked(resolveProviderCredential).mockResolvedValue({
    authMethod: 'api-key',
    secret: 'sk-vision',
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the call reads the method, the secret and the endpoint alone
  } as Awaited<ReturnType<typeof resolveProviderCredential>>);
});

afterEach(() => {
  setSafeFetchResolverForTests(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('createBuilderModel — a turn that carries pictures', () => {
  it('sends an Anthropic connector the picture as an image block', async () => {
    const seen = stubProviders();
    const model = createBuilderModel(ctx, {
      organizationId: 'org_a',
      target: { providerSlug: 'claude-like', modelId: 'vision-1' },
      maxTokens: 512,
    });

    const reply = await model({
      messages: [
        { role: 'system', content: 'READ IT' },
        { role: 'user', content: 'Read this image.', images: [IMAGE] },
      ],
      temperature: 0,
      turn: 1,
    });

    expect(reply.content).toBe('A diagram.');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://claude-like.example.com/v1/messages');
    expect(seen[0]?.body).toMatchObject({
      model: 'vision-1',
      system: 'READ IT',
      max_tokens: 512,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read this image.' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aWJt' },
            },
          ],
        },
      ],
    });
  });

  it('sends an OpenAI-compatible connector the picture as a data URL part', async () => {
    const seen = stubProviders();
    const model = createBuilderModel(ctx, {
      organizationId: 'org_a',
      target: { providerSlug: 'gpt-like', modelId: 'vision-1' },
      maxTokens: 512,
    });

    await model({
      messages: [
        { role: 'system', content: 'READ IT' },
        { role: 'user', content: 'Read this image.', images: [IMAGE] },
      ],
      temperature: 0,
      turn: 1,
    });

    expect(seen[0]?.url).toBe(
      'https://gpt-like.example.com/v1/chat/completions',
    );
    expect(seen[0]?.body).toMatchObject({
      model: 'vision-1',
      temperature: 0,
      messages: [
        { role: 'system', content: 'READ IT' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read this image.' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,aWJt' },
            },
          ],
        },
      ],
    });
  });

  it("sends OpenAI's modern dialect the same picture part", async () => {
    const seen = stubProviders();
    const model = createBuilderModel(ctx, {
      organizationId: 'org_a',
      target: { providerSlug: 'modern-gpt', modelId: 'vision-1' },
      maxTokens: 512,
    });

    await model({
      messages: [
        { role: 'user', content: 'Read this image.', images: [IMAGE] },
      ],
      temperature: 0,
      turn: 1,
    });

    expect(seen[0]?.body).toMatchObject({
      model: 'vision-1',
      max_completion_tokens: 512,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read this image.' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,aWJt' },
            },
          ],
        },
      ],
    });
  });

  it('keeps a turn without pictures a plain string, as it always was', async () => {
    const seen = stubProviders();
    const model = createBuilderModel(ctx, {
      organizationId: 'org_a',
      target: { providerSlug: 'gpt-like', modelId: 'chat-1' },
      maxTokens: 48,
    });

    await model({
      messages: [{ role: 'user', content: 'Name this thread.' }],
      temperature: 0.3,
      turn: 1,
    });

    expect(seen[0]?.body).toMatchObject({
      messages: [{ role: 'user', content: 'Name this thread.' }],
    });
  });
});
