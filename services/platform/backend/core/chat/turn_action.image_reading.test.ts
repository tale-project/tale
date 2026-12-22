// @vitest-environment node

/**
 * A turn whose model cannot see pictures reads them through the
 * organization's vision model [CHAT-R52]. Driven through `executeTurn` and the
 * real model calls against a stubbed network: the chat model's request body
 * carries what the vision model read and no image block, the vision model's
 * body carries the picture, a model that sees is sent pictures and nothing is
 * read, and a regenerate or a later turn reads nothing again.
 */

import { modelCatalogEntrySchema } from '@tale/shared/schemas/providers';
import { providerDefinitionSchema } from '@tale/shared/schemas/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TurnStore } from '../../../lib/chat/turn';
import type { ChatMessage } from '../../../lib/chat/types';
import { setSafeFetchResolverForTests } from '../../../lib/net/safe-fetch';
import { createCtxShim } from '../../lib/ctx-shim';
import type { ActionCtx } from '../lib/ctx';
import { orgSlugFromIdOrNull } from '../lib/helpers/org_slug';
import { resolveProvidersForOrgId } from '../lib/providers/org_providers';
import { resolveModel } from '../lib/providers/resolve_model';
import { resolveOrgVisionModel } from '../lib/providers/resolve_vision_model';
import { readBlobBytes } from '../lib/storage/blob_access';
import { resolveProviderCredential } from '../provider_credentials/resolve_credential';
import type { CallMeter } from './call_meter';
import { forgetImageReadings } from './image_reading';
import { executeTurn, type ExecuteTurnOverrides } from './turn_action';

vi.mock('../lib/providers/resolve_model', () => ({ resolveModel: vi.fn() }));
vi.mock('../lib/providers/resolve_chat_model', () => ({
  resolveChatModel: vi.fn(),
}));
vi.mock('../lib/providers/resolve_vision_model', () => ({
  resolveOrgVisionModel: vi.fn(),
}));
vi.mock('../lib/providers/org_providers', () => ({
  resolveProvidersForOrgId: vi.fn(),
}));
vi.mock('../lib/providers/servable_catalog', () => ({
  getOrgProviderCatalog: vi.fn(() => Promise.resolve([])),
  getOrgServableCatalog: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../provider_credentials/resolve_credential', () => ({
  resolveProviderCredential: vi.fn(),
}));
vi.mock('../lib/storage/blob_access', () => ({ readBlobBytes: vi.fn() }));
vi.mock('../lib/helpers/org_slug', () => ({ orgSlugFromIdOrNull: vi.fn() }));
vi.mock('./project_context', () => ({
  resolveProjectContext: vi.fn(() => Promise.resolve(undefined)),
}));

const ORG = 'org_1';
const USER = 'user_1';

const TEXT_ONLY = modelCatalogEntrySchema.parse({
  id: 'text-1',
  provider: 'acme',
  tags: ['chat'],
  supportsTools: true,
  supportsVision: false,
  contextWindow: 100_000,
});
const SEES = modelCatalogEntrySchema.parse({
  id: 'sees-1',
  provider: 'acme',
  tags: ['chat'],
  supportsTools: true,
  supportsVision: true,
  contextWindow: 100_000,
});

const CHAT_CONNECTOR = providerDefinitionSchema.parse({
  name: 'acme',
  displayName: 'Acme',
  apiFormat: 'openai',
  baseUrl: 'https://text.example/v1',
  catalog: { source: 'none' },
  embedding: 'unknown',
  auth: [{ method: 'api-key' }],
});
const VISION_CONNECTOR = providerDefinitionSchema.parse({
  name: 'visionco',
  displayName: 'Vision Co',
  apiFormat: 'openai',
  baseUrl: 'https://vision.example/v1',
  catalog: { source: 'none' },
  embedding: 'unknown',
  auth: [{ method: 'api-key' }],
});

/** The pictures of the thread, by blob ref: their bytes, and what the vision
 * model reads in them (keyed by the base64 the vision call carries). */
const PICTURES = {
  's3:acme/auth.png': {
    bytes: Uint8Array.from([1, 2, 3]),
    base64: 'AQID',
    reading: 'Concept A: sign-in\nUser -> Gateway -> Token service',
  },
  's3:acme/data.png': {
    bytes: Uint8Array.from([4, 5, 6]),
    base64: 'BAUG',
    reading: 'Concept B: data flow\nQueue -> Worker -> Store',
  },
} as const;
type PictureRef = keyof typeof PICTURES;

function attachment(ref: PictureRef, name: string) {
  return {
    fileId: ref,
    fileName: name,
    fileType: 'image/png',
    fileSize: 3,
  };
}

function userRow(text: string, ...pictures: [PictureRef, string][]) {
  return {
    role: 'user' as const,
    parts: [
      { type: 'text' as const, text },
      ...pictures.map(([ref, name]) => ({
        type: 'attachment' as const,
        name,
        mediaType: 'image/png',
        fileId: ref,
        sizeBytes: 3,
      })),
    ],
  } satisfies ChatMessage;
}

interface SentRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** Stub the network: the chat provider streams one short reply, the vision
 * provider answers each picture with its reading. Every request is recorded. */
function stubNetwork(): { chat: SentRequest[]; vision: SentRequest[] } {
  const chat: SentRequest[] = [];
  const vision: SentRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : String(input);
      const parsed: unknown =
        typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const body: Record<string, unknown> =
        typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
      if (url.startsWith('https://vision.example/')) {
        vision.push({ url, body });
        const carried = JSON.stringify(body);
        const picture = Object.values(PICTURES).find((candidate) =>
          carried.includes(`base64,${candidate.base64}`),
        );
        return Response.json({
          choices: [{ message: { content: picture?.reading ?? 'unknown' } }],
          usage: { prompt_tokens: 1500, completion_tokens: 120 },
        });
      }
      if (url.startsWith('https://text.example/')) {
        chat.push({ url, body });
        return new Response(
          `data: ${JSON.stringify({
            choices: [
              { index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 900, completion_tokens: 3 },
          })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      throw new Error(`the stub network was asked for ${url}`);
    }),
  );
  return { chat, vision };
}

/** What the model was sent as its turn, as one string. */
function sentText(request: SentRequest | undefined): string {
  return JSON.stringify(request?.body.messages ?? []);
}

/** Whether any message of the request carries an image part. */
function carriesImage(request: SentRequest | undefined): boolean {
  return JSON.stringify(request?.body.messages ?? []).includes('image_url');
}

function ctxFor(
  history: readonly ChatMessage[],
  options: { project?: string } = {},
) {
  const ctx = createCtxShim({
    'governance/queries:checkModelAccessInternal': async () => ({
      allowed: true,
    }),
    'chat/branches:getThreadLineageIds': async () => ({
      rootId: 'thread_1',
      threadIds: ['thread_1'],
    }),
    'projects/internal_queries:getProjectIdForThread': async () =>
      options.project ?? null,
    'governance/queries:getContextCapInternal': async () => null,
    'governance/internal_queries:getPolicyConfigInternal': async () => null,
    'user_preferences/queries:getCustomInstructionsInternal': async () => null,
    'chat/handover:getTaskHandoverInternal': async () => ({ projects: [] }),
    'chat/messages:listRecentForTurnInternal': async () => ({
      messages: history,
      omittedCount: 0,
    }),
    'file_metadata/internal_queries:filterStorageIdsReadable': async (raw) =>
      (raw as { storageIds: string[] }).storageIds,
    'file_metadata/internal_queries:getByStorageId': async () => ({
      fileName: 'picture.png',
      contentType: 'image/png',
      size: 3,
    }),
    'file_metadata/internal_mutations:bindStorageIdsToThread': async () => null,
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the shim answers every name the turn reads
  return ctx as unknown as ActionCtx;
}

/** An in-memory turn store: what the person's message and the reply wrote. */
function memoryStore() {
  const appended: Array<Record<string, unknown>> = [];
  const store: TurnStore = {
    beginTurn: async (setup) => {
      const userMessage =
        setup.userParts !== undefined
          ? { id: 'msg_user', sequence: 1 }
          : undefined;
      if (setup.userParts !== undefined) {
        appended.push({ role: 'user', parts: setup.userParts });
      }
      return {
        ...(userMessage !== undefined ? { userMessage } : {}),
        assistantMessage: { id: 'msg_reply', sequence: 2 },
      };
    },
    appendMessage: async (message) => {
      appended.push({ ...message });
      return { id: 'msg_x', sequence: 3 };
    },
    streamProgress: async () => ({ cancelRequested: false }),
    updateAssistantParts: async () => undefined,
    finalizeAssistantMessage: async () => undefined,
    endGeneration: async () => undefined,
  };
  return { store, appended };
}

/** The host's meter for the reads: admits every call and records the subject
 * the turn named and what it held and booked. */
function imageMeter(admits = true) {
  const subjects: Array<Record<string, unknown>> = [];
  const meter = {
    open: vi.fn(async (_call: Parameters<CallMeter['open']>[0]) =>
      admits ? { lease: 'lease' } : null,
    ),
    settle: vi.fn(
      async (_lease: unknown, _usage: Parameters<CallMeter['settle']>[1]) =>
        undefined,
    ),
    release: vi.fn(async (_lease: unknown) => undefined),
  };
  const meterImageReads: NonNullable<
    ExecuteTurnOverrides['meterImageReads']
  > = (subject) => {
    subjects.push({ ...subject });
    return meter;
  };
  return { meter, meterImageReads, subjects };
}

function overridesFor(
  store: TurnStore,
  meterImageReads?: ExecuteTurnOverrides['meterImageReads'],
): ExecuteTurnOverrides {
  return {
    deps: { store, usage: { record: async () => undefined } },
    ...(meterImageReads !== undefined ? { meterImageReads } : {}),
  };
}

const ARGS = {
  organizationId: ORG,
  userId: USER,
  threadId: 'thread_1',
  locale: 'en',
} as const;

beforeEach(() => {
  // Calls the mocked ports saw in an earlier test are not this one's.
  vi.clearAllMocks();
  forgetImageReadings();
  setSafeFetchResolverForTests(() =>
    Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.mocked(resolveModel).mockImplementation(async (_ctx, _org, modelId) => ({
    connector: CHAT_CONNECTOR,
    entry: modelId === 'sees-1' ? SEES : TEXT_ONLY,
  }));
  vi.mocked(resolveProviderCredential).mockImplementation(
    async (_ctx, args) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the turn reads the method, the secret and the endpoint alone
      ({
        authMethod: 'api-key',
        secret: args.providerSlug === 'visionco' ? 'sk-vision' : 'sk-chat',
      }) as Awaited<ReturnType<typeof resolveProviderCredential>>,
  );
  vi.mocked(resolveProvidersForOrgId).mockResolvedValue([
    CHAT_CONNECTOR,
    VISION_CONNECTOR,
  ]);
  vi.mocked(resolveOrgVisionModel).mockResolvedValue({
    providerSlug: 'visionco',
    modelId: 'qwen-vl',
    source: 'cheapest',
  });
  vi.mocked(orgSlugFromIdOrNull).mockResolvedValue('acme');
  vi.mocked(readBlobBytes).mockImplementation(async (_slug, ref) => {
    const picture = PICTURES[ref as PictureRef];
    if (picture === undefined) throw new Error('NoSuchKey');
    return picture.bytes;
  });
});

afterEach(() => {
  setSafeFetchResolverForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('executeTurn — a model that cannot see pictures is told what the vision model read [CHAT-R52]', () => {
  it('sends the chat model the readings and no picture, and the vision model the pictures', async () => {
    const network = stubNetwork();
    const { store, appended } = memoryStore();
    const metered = imageMeter();

    const outcome = await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'One slide per concept, please.',
        modelId: 'text-1',
        providerSlug: 'acme',
        apiKeyId: 'key_1',
        attachments: [
          attachment('s3:acme/auth.png', 'auth.png'),
          attachment('s3:acme/data.png', 'data.png'),
        ],
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(outcome.status).toBe('completed');
    // The vision model got each picture, as an image block, at temperature 0.
    expect(network.vision).toHaveLength(2);
    for (const request of network.vision) {
      expect(request.url).toBe('https://vision.example/v1/chat/completions');
      expect(request.body).toMatchObject({
        model: 'qwen-vl',
        temperature: 0,
        max_tokens: 2500,
      });
      expect(carriesImage(request)).toBe(true);
    }
    // The chat model got one request: the readings in text, no picture.
    expect(network.chat).toHaveLength(1);
    const sent = sentText(network.chat[0]);
    expect(sent).toContain('Concept A: sign-in');
    expect(sent).toContain('Concept B: data flow');
    expect(sent).toContain('<untrusted_source tool=\\"image_reading\\">');
    expect(sent).toContain('[attachment: auth.png]');
    expect(sent).toContain('ref: s3:acme/auth.png');
    expect(carriesImage(network.chat[0])).toBe(false);
    // The reading belongs to the model-facing turn only: the stored bubble is
    // the typed words and the attachment parts.
    const stored = JSON.stringify(appended);
    expect(stored).toContain('One slide per concept, please.');
    expect(stored).not.toContain('Concept A');
    expect(stored).not.toContain('untrusted_source');
  });

  it('holds and books each read as the person’s, under the lane’s own label, with the key and the project', async () => {
    stubNetwork();
    const { store } = memoryStore();
    const metered = imageMeter();

    await executeTurn(
      ctxFor([], { project: 'project_1' }),
      {
        ...ARGS,
        userText: 'Read them.',
        modelId: 'text-1',
        providerSlug: 'acme',
        apiKeyId: 'key_1',
        attachments: [
          attachment('s3:acme/auth.png', 'auth.png'),
          attachment('s3:acme/data.png', 'data.png'),
        ],
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(metered.subjects).toEqual([
      {
        userId: USER,
        agentSlug: 'image-read',
        apiKeyId: 'key_1',
        projectIds: ['project_1'],
      },
    ]);
    expect(metered.meter.open).toHaveBeenCalledTimes(2);
    expect(metered.meter.open).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'visionco', model: 'qwen-vl' }),
    );
    expect(metered.meter.settle).toHaveBeenCalledTimes(2);
    expect(metered.meter.settle).toHaveBeenCalledWith('lease', {
      provider: 'visionco',
      model: 'qwen-vl',
      inputTokens: 1500,
      outputTokens: 120,
    });
  });

  it('sends a model that sees the pictures themselves, and reads nothing', async () => {
    const network = stubNetwork();
    const { store } = memoryStore();
    const metered = imageMeter();

    await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'What do these show?',
        modelId: 'sees-1',
        providerSlug: 'acme',
        attachments: [attachment('s3:acme/auth.png', 'auth.png')],
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(network.vision).toHaveLength(0);
    expect(network.chat).toHaveLength(1);
    expect(carriesImage(network.chat[0])).toBe(true);
    expect(sentText(network.chat[0])).not.toContain('image_reading');
    expect(vi.mocked(resolveOrgVisionModel)).not.toHaveBeenCalled();
    expect(metered.meter.open).not.toHaveBeenCalled();
    expect(metered.subjects).toHaveLength(0);
  });

  it('reads no picture of a turn that carries none', async () => {
    const network = stubNetwork();
    const { store } = memoryStore();
    const metered = imageMeter();

    await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'Hello',
        modelId: 'text-1',
        providerSlug: 'acme',
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(network.vision).toHaveLength(0);
    expect(vi.mocked(resolveOrgVisionModel)).not.toHaveBeenCalled();
  });

  it('reads pictures an earlier message carried, once, and a regenerate reads nothing again', async () => {
    const network = stubNetwork();
    const metered = imageMeter();
    const history = [
      userRow('One slide per concept.', ['s3:acme/auth.png', 'auth.png']),
      {
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'Which deck?' }],
      },
    ] satisfies ChatMessage[];

    // A later turn: the earlier message's picture is read for it.
    await executeTurn(
      ctxFor(history),
      {
        ...ARGS,
        userText: 'The board deck.',
        modelId: 'text-1',
        providerSlug: 'acme',
      },
      overridesFor(memoryStore().store, metered.meterImageReads),
    );
    expect(network.vision).toHaveLength(1);
    expect(sentText(network.chat[0])).toContain('Concept A: sign-in');

    // The reply is regenerated: the same message is sent again.
    const regenerate = [
      userRow('The board deck.', ['s3:acme/data.png', 'data.png']),
    ] satisfies ChatMessage[];
    await executeTurn(
      ctxFor([...history, ...regenerate]),
      {
        ...ARGS,
        userText: 'The board deck.',
        modelId: 'text-1',
        providerSlug: 'acme',
        resend: true,
      },
      overridesFor(memoryStore().store, metered.meterImageReads),
    );
    // Only the picture of the regenerated message was new.
    expect(network.vision).toHaveLength(2);
    expect(sentText(network.chat[1])).toContain('Concept A: sign-in');
    expect(sentText(network.chat[1])).toContain('Concept B: data flow');

    // Another turn on the same thread reads neither again.
    await executeTurn(
      ctxFor([...history, ...regenerate]),
      {
        ...ARGS,
        userText: 'And the speaker notes?',
        modelId: 'text-1',
        providerSlug: 'acme',
      },
      overridesFor(memoryStore().store, metered.meterImageReads),
    );
    expect(network.vision).toHaveLength(2);
    expect(metered.meter.open).toHaveBeenCalledTimes(2);
    expect(sentText(network.chat[2])).toContain('Concept B: data flow');
  });

  it('tells the model why a picture was not read when a limit refused the read, and the turn goes on', async () => {
    const network = stubNetwork();
    const { store } = memoryStore();
    const metered = imageMeter(false);

    const outcome = await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'Read it.',
        modelId: 'text-1',
        providerSlug: 'acme',
        attachments: [attachment('s3:acme/auth.png', 'auth.png')],
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(outcome.status).toBe('completed');
    expect(network.vision).toHaveLength(0);
    const sent = sentText(network.chat[0]);
    expect(sent).toContain('a usage limit that applies here is reached');
    expect(sent).toContain('No OCR program exists in the sandbox');
  });

  it('tells the model when the organization has no model that reads images', async () => {
    const network = stubNetwork();
    vi.mocked(resolveOrgVisionModel).mockResolvedValue(null);
    const { store } = memoryStore();
    const metered = imageMeter();

    await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'Read it.',
        modelId: 'text-1',
        providerSlug: 'acme',
        attachments: [attachment('s3:acme/auth.png', 'auth.png')],
      },
      overridesFor(store, metered.meterImageReads),
    );

    expect(network.vision).toHaveLength(0);
    expect(sentText(network.chat[0])).toContain(
      'the organization has no model that reads images',
    );
    expect(metered.meter.open).not.toHaveBeenCalled();
  });

  it('leaves a host that holds no meter for these reads exactly as it was', async () => {
    const network = stubNetwork();
    const { store } = memoryStore();

    await executeTurn(
      ctxFor([]),
      {
        ...ARGS,
        userText: 'Read it.',
        modelId: 'text-1',
        providerSlug: 'acme',
        attachments: [attachment('s3:acme/auth.png', 'auth.png')],
      },
      overridesFor(store),
    );

    expect(network.vision).toHaveLength(0);
    expect(sentText(network.chat[0])).toContain('[attachment: auth.png]');
    expect(sentText(network.chat[0])).not.toContain('did not read it');
    expect(sentText(network.chat[0])).not.toContain('image_reading');
  });
});
