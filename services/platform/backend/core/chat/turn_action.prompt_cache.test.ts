// @vitest-environment node

/**
 * What a chat turn's model call marks for the provider's prompt cache. A
 * provider that caches a repeated prefix on its own is sent the body as it
 * always was; Anthropic, and Claude behind OpenRouter, cache only what a
 * request marks — the system prompt's parts and the conversation before the
 * newest message. Driven against a stubbed provider that records the body.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  ModelCallRequest,
  ModelStreamChunk,
} from '../../../lib/chat/turn';
import type { ActionCtx } from '../lib/ctx';
import { loadProviderDefinitions } from '../lib/providers/load_system_config';
import { createDirectModelCall, type DirectWire } from './turn_action';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- unread without attachments
const ctx = {} as ActionCtx;

function shipped(name: string) {
  const connector = loadProviderDefinitions().find(
    (provider) => provider.name === name,
  );
  if (connector === undefined) throw new Error(`no shipped ${name}`);
  return connector;
}

const SHARED = 'THE AGENT’S INSTRUCTIONS';
const PERSONAL = 'THE PERSON’S BLOCK';

function request(model: string): ModelCallRequest {
  return {
    organizationId: 'org_a',
    model,
    providerSlug: 'any',
    system: `${SHARED}\n\n${PERSONAL}`,
    systemParts: [SHARED, PERSONAL],
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      {
        role: 'user',
        parts: [{ type: 'text', text: 'next question\n\n[Current time: …]' }],
      },
    ],
    execution: { mode: 'direct' },
    sampling: { maxTokens: 1024 },
  };
}

/** Stub the provider: record each request body, answer one short stream in
 * the dialect asked. */
function stubProvider(dialect: 'openai' | 'anthropic'): unknown[] {
  const bodies: unknown[] = [];
  const frames =
    dialect === 'openai'
      ? [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]
      : [
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = init?.body;
    bodies.push(typeof body === 'string' ? JSON.parse(body) : null);
    return new Response(frames.join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return bodies;
}

async function drain(stream: AsyncIterable<ModelStreamChunk>): Promise<void> {
  for await (const _chunk of stream) {
    // The body is what these tests read.
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a chat turn’s model call and the prompt cache', () => {
  it('marks Claude’s system parts and the conversation on OpenRouter’s content parts', async () => {
    const bodies = stubProvider('openai');
    const openrouter = shipped('openrouter');
    const wire: DirectWire = {
      apiFormat: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
      attribution: {},
    };
    await drain(
      createDirectModelCall(
        ctx,
        'org_a',
        openrouter,
        wire,
      )(request('anthropic/claude-sonnet-5')),
    );
    const [body] = bodies as {
      messages: { role: string; content: unknown }[];
    }[];
    expect(body?.messages[0]?.content).toEqual([
      { type: 'text', text: SHARED, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: PERSONAL, cache_control: { type: 'ephemeral' } },
    ]);
    // The newest message carries the clock, so the one before it is marked.
    expect(body?.messages[1]?.content).toEqual([
      {
        type: 'text',
        text: 'first question',
        cache_control: { type: 'ephemeral' },
      },
    ]);
    expect(body?.messages[3]?.content).toBe(
      'next question\n\n[Current time: …]',
    );
  });

  it('sends another vendor’s model on OpenRouter the body it always had', async () => {
    const bodies = stubProvider('openai');
    const wire: DirectWire = {
      apiFormat: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
      attribution: {},
    };
    await drain(
      createDirectModelCall(
        ctx,
        'org_a',
        shipped('openrouter'),
        wire,
      )(request('openai/gpt-5.6-luna')),
    );
    expect(JSON.stringify(bodies[0])).not.toContain('cache_control');
    expect(
      (bodies[0] as { messages: { content: unknown }[] }).messages[0]?.content,
    ).toBe(`${SHARED}\n\n${PERSONAL}`);
  });

  it('marks Anthropic’s system blocks and the conversation on its own wire', async () => {
    const bodies = stubProvider('anthropic');
    const wire: DirectWire = {
      apiFormat: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
      attribution: {},
    };
    await drain(
      createDirectModelCall(
        ctx,
        'org_a',
        shipped('anthropic'),
        wire,
      )(request('claude-sonnet-5')),
    );
    const [body] = bodies as {
      system: unknown;
      messages: { content: unknown }[];
    }[];
    expect(body?.system).toEqual([
      { type: 'text', text: SHARED, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: PERSONAL, cache_control: { type: 'ephemeral' } },
    ]);
    expect(body?.messages[1]?.content).toEqual([
      {
        type: 'text',
        text: 'first answer',
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });
});
