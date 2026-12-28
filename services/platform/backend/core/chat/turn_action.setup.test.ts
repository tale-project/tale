// @vitest-environment node

/**
 * A turn's setup reads run side by side, and a budget admission the host
 * started is measured beside them: its verdict still comes before every one
 * of theirs, so a reached cap refuses first, before any credential is
 * resolved or any row written.
 */

import { modelCatalogEntrySchema } from '@tale/shared/schemas/providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { settled } from '../../../lib/utils/settled';
import { createCtxShim } from '../../lib/ctx-shim';
import type { ActionCtx } from '../lib/ctx';
import { resolveChatModel } from '../lib/providers/resolve_chat_model';
import { resolveModel } from '../lib/providers/resolve_model';
import { resolveProviderCredential } from '../provider_credentials/resolve_credential';
import { executeTurn, type ExecuteTurnOverrides } from './turn_action';

vi.mock('../lib/providers/resolve_model', () => ({ resolveModel: vi.fn() }));
vi.mock('../lib/providers/resolve_chat_model', () => ({
  resolveChatModel: vi.fn(),
}));
vi.mock('../provider_credentials/resolve_credential', () => ({
  resolveProviderCredential: vi.fn(),
}));

const ENTRY = modelCatalogEntrySchema.parse({
  id: 'model-a',
  provider: 'acme',
  tags: ['chat'],
  supportsTools: true,
  supportsVision: false,
  contextWindow: 100_000,
});

const ARGS = {
  organizationId: 'org_1',
  userId: 'user_1',
  threadId: 'thread_1',
  userText: 'hello',
  modelId: 'model-a',
  locale: 'en',
} as const;

/** The reads a turn's setup makes, answered in memory and recorded. */
function setupCtx(options: { allowed?: boolean } = {}) {
  const calls: string[] = [];
  const answer =
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      calls.push(name);
      return value;
    };
  const ctx = createCtxShim({
    'governance/queries:checkModelAccessInternal': answer(
      'access',
      options.allowed === false
        ? { allowed: false, reason: 'Not for you.' }
        : { allowed: true },
    ),
    'chat/branches:getThreadLineageIds': answer('lineage', {
      rootId: 'thread_1',
      threadIds: ['thread_1'],
    }),
    'projects/internal_queries:getProjectIdForThread': answer('project', null),
    'governance/queries:getContextCapInternal': answer('cap', null),
    'governance/internal_queries:getPolicyConfigInternal': answer(
      'policy',
      null,
    ),
    'user_preferences/queries:getCustomInstructionsInternal': answer(
      'instructions',
      null,
    ),
    'chat/handover:getTaskHandoverInternal': answer('handover', {
      projects: [],
    }),
    'chat/messages:listRecentForTurnInternal': answer('history', {
      messages: [],
      omittedCount: 0,
    }),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the shim answers every name the setup reads
  return { ctx: ctx as unknown as ActionCtx, calls };
}

function overrides(
  admission?: Promise<PromiseSettledResult<void>>,
): ExecuteTurnOverrides {
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no write port is reached before the verdicts under test
    deps: { store: {}, usage: {} } as unknown as ExecuteTurnOverrides['deps'],
    ...(admission !== undefined ? { admission } : {}),
  };
}

function deferred(): {
  promise: Promise<void>;
  reject: (error: Error) => void;
  resolve: () => void;
} {
  let reject: (error: Error) => void = () => undefined;
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

beforeEach(() => {
  vi.mocked(resolveModel).mockReset();
  vi.mocked(resolveModel).mockResolvedValue({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the setup reads only the connector's name and wire
    connector: {
      name: 'acme',
      apiFormat: 'openai',
      baseUrl: 'https://models.invalid/v1',
    } as Awaited<ReturnType<typeof resolveModel>>['connector'],
    entry: ENTRY,
  });
  vi.mocked(resolveProviderCredential).mockReset();
  vi.mocked(resolveProviderCredential).mockRejectedValue(
    new Error('reached the credential'),
  );
});

describe('executeTurn — the setup before the model call', () => {
  it('starts its reads before the budget admission answers, and judges the admission first [CHAT-R6]', async () => {
    const { ctx, calls } = setupCtx({ allowed: false });
    const admission = deferred();
    const turn = executeTurn(ctx, ARGS, overrides(settled(admission.promise)));
    // The reads are under way while the measure is still out.
    await vi.waitFor(() => {
      expect(calls).toEqual(
        expect.arrayContaining(['access', 'lineage', 'cap', 'handover']),
      );
    });
    const reached = new Error('BUDGET_EXCEEDED');
    admission.reject(reached);
    // The model access would refuse too: the cap refuses first.
    await expect(turn).rejects.toBe(reached);
    expect(resolveProviderCredential).not.toHaveBeenCalled();
  });

  it('resolves no credential for a turn its model access refuses', async () => {
    const { ctx } = setupCtx({ allowed: false });
    const outcome = await executeTurn(ctx, ARGS, overrides());
    expect(outcome).toMatchObject({ status: 'refused', persisted: false });
    expect(resolveProviderCredential).not.toHaveBeenCalled();
  });

  it('resolves the credential beside the reads once the turn is admitted', async () => {
    const { ctx, calls } = setupCtx();
    const admission = deferred();
    const turn = executeTurn(ctx, ARGS, overrides(settled(admission.promise)));
    await vi.waitFor(() => {
      expect(calls).toContain('access');
    });
    expect(resolveProviderCredential).not.toHaveBeenCalled();
    admission.resolve();
    await expect(turn).rejects.toThrow('reached the credential');
    expect(resolveProviderCredential).toHaveBeenCalledTimes(1);
    // The history was read beside the credential, not after it.
    expect(calls).toContain('history');
  });
});

describe('executeTurn on Auto', () => {
  it('starts the reads every turn makes before the Auto pick answers', async () => {
    const { ctx, calls } = setupCtx();
    let pick: (
      value: Awaited<ReturnType<typeof resolveChatModel>>,
    ) => void = () => undefined;
    vi.mocked(resolveChatModel).mockReturnValue(
      new Promise((resolve) => {
        pick = resolve;
      }),
    );
    const { modelId: _named, ...rest } = ARGS;
    const turn = executeTurn(
      ctx,
      { ...rest, modelSelection: 'auto' },
      overrides(),
    );
    await vi.waitFor(() => {
      expect(calls).toEqual(
        expect.arrayContaining(['lineage', 'cap', 'policy', 'handover']),
      );
    });
    // Nothing that needs the model has been asked yet.
    expect(calls).not.toContain('access');
    pick({
      ok: true,
      pick: {
        providerSlug: 'acme',
        modelId: 'model-a',
        source: 'preferred',
        band: 'standard',
        highStakes: false,
      },
    });
    await expect(turn).rejects.toThrow('reached the credential');
    expect(calls).toContain('access');
  });
});
