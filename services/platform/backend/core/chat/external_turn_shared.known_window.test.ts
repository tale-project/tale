// @vitest-environment node

/**
 * An agent on a gateway declared without a model list works in the window its
 * model really has. The credential's allowlist is all such a provider says, so
 * every window used to be the assumed 128,000 tokens, and OpenCode, which
 * keeps 32,000 of it free for the answer, summarised its conversation every
 * few steps. The resolver, the allowlist's catalog, Tale's shipped catalogs
 * and the exec the harness starts with all run for real here; only the
 * organization's providers, its credential and its context limit are stand-ins.
 *
 * The organization's context limit goes on narrowing that window: it is how an
 * operator keeps an agent's conversation smaller than a million tokens.
 */

import { providerDefinitionSchema } from '@tale/shared/schemas/providers';
import { describe, expect, it, vi } from 'vitest';

import { functionRefName } from '../../../lib/shared/handlers/function-refs';
import type { ActionCtx } from '../lib/ctx';
import {
  buildExternalTurnExec,
  resolveHarnessTurnModelLimits,
} from './external_turn_shared';

const GATEWAY = providerDefinitionSchema.parse({
  name: 'gateway',
  displayName: 'Gateway',
  apiFormat: 'openai',
  baseUrl: 'https://gateway.example.test/v1',
  catalog: { source: 'none' },
  auth: [{ method: 'api-key' }],
});

vi.mock('../lib/providers/org_providers', () => ({
  resolveProvidersForOrgId: async () => [GATEWAY],
}));

const ALLOWLIST = ['claude-opus-5-6', 'gpt-5-eu-prod'];

/** A ctx of an organization whose context limit is `cap`. */
function orgWithContextLimit(cap: number | null): ActionCtx {
  const answers: Record<string, unknown> = {
    'provider_credentials/queries:getDefaultCredentialInternal': {
      _id: 'credential-1',
      status: 'active',
      authMethod: 'api-key',
      modelAllowlist: ALLOWLIST,
    },
    'sandbox/session_queries:getSessionOpAttribution': { userId: 'user-ada' },
    'governance/queries:getContextCapInternal': cap,
  };
  return {
    runQuery: async (ref: unknown) => {
      const name = functionRefName(ref);
      if (!(name in answers)) throw new Error(`unexpected query ${name}`);
      return answers[name];
    },
  } as unknown as ActionCtx;
}

const limitsOf = (modelId: string, cap: number | null = null) =>
  resolveHarnessTurnModelLimits(orgWithContextLimit(cap), {
    organizationId: 'org-1',
    providerSlug: GATEWAY.name,
    modelId,
    sessionId: 'pa-reviewer',
    execId: 'exec-1',
    kind: 'task-agent',
  });

/** What OpenCode is told about its model: it compacts once a step's tokens
 * pass `context` less the room for one answer. */
async function openCodeLimit(modelId: string, cap: number | null = null) {
  const exec = buildExternalTurnExec({
    harness: 'opencode',
    gatewayModel: modelId,
    ...(await limitsOf(modelId, cap)),
    serving: { kind: 'gateway', token: 'test-token' } as never,
    instructions: 'Review the change.',
    prompt: 'Begin.',
    conversation: 'task-1',
    execId: 'exec-1',
  });
  const config = JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
    provider?: Record<
      string,
      { models?: Record<string, { limit?: unknown }> } | undefined
    >;
  };
  return Object.values(config.provider ?? {})
    .map((provider) => provider?.models?.[modelId]?.limit)
    .find((limit) => limit !== undefined);
}

describe('the window of an agent on a gateway declared without a model list', () => {
  it('is the one Tale knows for the model, as is its reply limit [PROV-R12]', async () => {
    expect(await limitsOf('claude-opus-5-6')).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    expect(await openCodeLimit('claude-opus-5-6')).toEqual({
      context: 1_000_000,
      output: 128_000,
    });
  });

  it('is the assumed one for an id nobody knows', async () => {
    expect(await limitsOf('gpt-5-eu-prod')).toEqual({ contextWindow: 128_000 });
  });

  it.each([
    // An operator's own number, above and below the reply limit.
    [300_000, { context: 300_000, output: 128_000 }],
    [100_000, { context: 100_000, output: 100_000 }],
    // A limit above the window never widens it.
    [2_000_000, { context: 1_000_000, output: 128_000 }],
  ])(
    "is narrowed by the organization's context limit of %i tokens, never widened",
    async (cap, limit) => {
      expect(await limitsOf('claude-opus-5-6', cap)).toEqual({
        contextWindow: limit.context,
        maxOutputTokens: limit.output,
      });
      expect(await openCodeLimit('claude-opus-5-6', cap)).toEqual(limit);
    },
  );
});
