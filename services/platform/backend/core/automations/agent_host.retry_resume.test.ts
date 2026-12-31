/**
 * An errored automation agent turn settles WITH the harness's conversation
 * handle, so the stepper's auto-retry can resume that conversation instead of
 * re-deriving the node from scratch — the REAL drive window, drain, parser
 * and end classification, with only the sandbox transport, the harvest and
 * the ctx shim replaced (the empty-answer lock's harness).
 *
 * Observed live (2026-09-18): a provider that answered 502 twice and then cut
 * its stream mid-chunk failed a 15-minute `repair_setup` turn twice; each
 * retry began with "The agent is starting up in the sandbox…", re-reading
 * every file the dead turn had already read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { functionRefName } from '../../../lib/shared/handlers/function-refs';

const io = vi.hoisted(() => ({ stdout: '' }));

vi.mock('../node_only/sandbox/helpers/session_client', async (importActual) => {
  const actual =
    await importActual<
      typeof import('../node_only/sandbox/helpers/session_client')
    >();
  return {
    ...actual,
    // The window closes a Claude turn's held stdin; no spawner answers here.
    sessionWriteExecStdin: async () => ({ ok: true }),
    sessionGetExecCheckpoint: async () => null,
    sessionPutExecCheckpoint: async () => undefined,
    drainSessionExecResilient: async (
      _sessionId: string,
      _body: unknown,
      _signal: AbortSignal,
      callbacks: { onStdout?: (chunk: string) => void },
    ) => {
      callbacks.onStdout?.(io.stdout);
      return {
        status: 'completed',
        exitCode: 0,
        durationMs: 1,
        stdoutBase64: '',
        stderrBase64: '',
        truncated: { stdout: false, stderr: false },
      };
    },
    sessionCancelExec: async () => true,
  };
});
vi.mock('../node_only/sandbox/session_exec', () => ({
  harvestSessionOutput: async () => ({ files: [], harvestSkipped: [] }),
}));

const { driveWorkflowAgentTurnImpl } = await import('./agent_host');

const KEYS = {
  organizationId: 'org-1',
  runId: 'run-1',
  nodeId: 'repair_setup',
  execId: 'exec-1',
  sessionId: 'wf-run-1',
  harness: 'claude-code',
  providerSlug: 'zai',
  gatewayModel: 'zai/glm-5.3-flash',
  deadlineAt: Date.now() + 60 * 60_000,
};

interface Call {
  name: string;
  args: Record<string, unknown>;
}

function makeCtx(
  brokerTokenHash?: string,
  cursorExecId = KEYS.execId,
  op: Record<string, unknown> = {},
) {
  const mutations: Call[] = [];
  const ctx = {
    runQuery: async (ref: unknown) => {
      const name = functionRefName(ref);
      if (name === 'automations/queries:readAgentCursor') {
        return {
          status: 'waiting',
          cursor: {
            node: KEYS.nodeId,
            agent: {
              execId: cursorExecId,
              sessionId: KEYS.sessionId,
              deadlineAt: KEYS.deadlineAt,
              providerSlug: KEYS.providerSlug,
              gatewayModel: KEYS.gatewayModel,
              harness: KEYS.harness,
              ...(brokerTokenHash !== undefined ? { brokerTokenHash } : {}),
              input: {},
            },
          },
        };
      }
      if (name === 'automations/human_asks:getPendingAskForExec') return null;
      if (name === 'sandbox/session_queries:getExternalTurnOpForFinalize') {
        return { execId: KEYS.execId, ...op };
      }
      throw new Error(`unexpected query ${name}`);
    },
    runMutation: async (ref: unknown, args: Record<string, unknown>) => {
      const name = functionRefName(ref);
      mutations.push({ name, args });
      if (name === 'sandbox/session_mutations:claimSessionOpFinalize') {
        return true;
      }
      return null;
    },
    runAction: async () => null,
    scheduler: {
      runAfter: async () => 'job',
      runAt: async () => 'job',
      cancel: async () => undefined,
    },
  };
  return { ctx: ctx as never, mutations };
}

const settledOf = (mutations: Call[]) =>
  mutations.filter((m) => m.name.endsWith(':recordAgentTurnSettled'));

/** One stream-json line per event. */
function ndjson(lines: Array<Record<string, unknown>>): string {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

const INIT = { type: 'system', subtype: 'init', session_id: 'conv-1' };

describe('a Claude subscription-access refusal', () => {
  it('never cools the replacement exec account from a stale drive', async () => {
    io.stdout = ndjson([
      INIT,
      {
        type: 'result',
        is_error: true,
        api_error_status: 403,
        result:
          'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access',
      },
    ]);
    const { ctx, mutations } = makeCtx(
      'replacement-account',
      'replacement-exec',
    );
    await driveWorkflowAgentTurnImpl(ctx, KEYS);
    expect(
      mutations.some(
        (m) =>
          m.name ===
          'provider_credentials/mutations:recordBrokerFailureInternal',
      ),
    ).toBe(false);
    expect(settledOf(mutations)).toEqual([]);
  });

  it('does not cool an account for an unrelated terminal 403', async () => {
    io.stdout = ndjson([
      INIT,
      {
        type: 'result',
        is_error: true,
        api_error_status: 403,
        result: 'Forbidden',
        session_id: 'conv-1',
      },
    ]);
    const { ctx, mutations } = makeCtx('selected-account');
    await driveWorkflowAgentTurnImpl(ctx, KEYS);
    expect(
      mutations.some(
        (m) =>
          m.name ===
          'provider_credentials/mutations:recordBrokerFailureInternal',
      ),
    ).toBe(false);
    expect(settledOf(mutations)[0]?.args).toMatchObject({
      result: { failureCode: 'harness_error', apiErrorStatus: 403 },
    });
  });

  it.each([true, false])(
    'cools only the selected broker account (broker=%s)',
    async (brokerServed) => {
      io.stdout = ndjson([
        INIT,
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 403,
          result:
            'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access',
          session_id: 'conv-1',
        },
      ]);
      const { ctx, mutations } = makeCtx(
        brokerServed ? 'selected-account' : undefined,
      );
      await driveWorkflowAgentTurnImpl(ctx, KEYS);
      const feedback = mutations.filter(
        (m) =>
          m.name ===
          'provider_credentials/mutations:recordBrokerFailureInternal',
      );
      expect(feedback).toEqual(
        brokerServed
          ? [
              {
                name: 'provider_credentials/mutations:recordBrokerFailureInternal',
                args: {
                  organizationId: 'org-1',
                  brokerTokenHash: 'selected-account',
                  apiErrorStatus: 403,
                  providerErrorKind: 'subscription_access_disabled',
                },
              },
            ]
          : [],
      );
      expect(settledOf(mutations)[0]?.args).toMatchObject({
        result: {
          failureCode: 'harness_error',
          apiErrorStatus: 403,
          agentSessionId: 'conv-1',
        },
      });
      if (brokerServed)
        expect(mutations.indexOf(feedback[0]!)).toBeLessThan(
          mutations.indexOf(settledOf(mutations)[0]!),
        );
    },
  );
});

beforeEach(() => {
  vi.clearAllMocks();
  io.stdout = '';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('a brokered automation agent reaching a vendor rate limit', () => {
  it.each(['claude-code', 'codex'])(
    '%s cools down the selected account before the retry can run',
    async (harness) => {
      io.stdout = ndjson(
        harness === 'codex'
          ? [
              { type: 'thread.started', thread_id: 'conv-429' },
              {
                type: 'turn.failed',
                error: {
                  message: "You've hit your usage limit. Try again later.",
                },
              },
            ]
          : [
              { type: 'system', subtype: 'init', session_id: 'conv-429' },
              {
                type: 'result',
                subtype: 'error_during_execution',
                is_error: true,
                api_error_status: 429,
                result: 'Rate limited',
                session_id: 'conv-429',
              },
            ],
      );
      const { ctx, mutations } = makeCtx('stable-selected-account-hash');

      await driveWorkflowAgentTurnImpl(ctx, { ...KEYS, harness });

      const cooldown = mutations.findIndex(
        (m) =>
          m.name ===
          'provider_credentials/mutations:recordBrokerFailureInternal',
      );
      const retry = mutations.findIndex((m) =>
        m.name.endsWith(':recordAgentTurnSettled'),
      );
      expect(cooldown).toBeGreaterThanOrEqual(0);
      expect(cooldown).toBeLessThan(retry);
      expect(mutations[cooldown]?.args).toEqual({
        organizationId: 'org-1',
        brokerTokenHash: 'stable-selected-account-hash',
        apiErrorStatus: 429,
      });
    },
  );
});

describe('a brokered automation agent turn the vendor answered 401', () => {
  // Observed live (2026-09-28): the token broker refreshed every account at
  // once and a turn's token was revoked mid-work ("401 OAuth access token
  // has been revoked"). The broker's rotation, not a fault of the account.
  const REVOKED = [
    INIT,
    {
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 401,
      result:
        'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
      session_id: 'conv-1',
    },
  ];

  it('settles as credential_rotated with the handle, and cools nothing down', async () => {
    io.stdout = ndjson(REVOKED);
    const { ctx, mutations } = makeCtx('stable-selected-account-hash');

    await driveWorkflowAgentTurnImpl(ctx, KEYS);

    expect(settledOf(mutations)[0]?.args).toMatchObject({
      result: {
        errored: true,
        failureCode: 'credential_rotated',
        apiErrorStatus: 401,
        agentSessionId: 'conv-1',
      },
    });
    expect(
      mutations.some(
        (m) =>
          m.name ===
          'provider_credentials/mutations:recordBrokerFailureInternal',
      ),
    ).toBe(false);
  });

  it('stays a harness error on a turn the broker did not serve', async () => {
    io.stdout = ndjson(REVOKED);
    const { ctx, mutations } = makeCtx();

    await driveWorkflowAgentTurnImpl(ctx, KEYS);

    expect(settledOf(mutations)[0]?.args).toMatchObject({
      result: { failureCode: 'harness_error', apiErrorStatus: 401 },
    });
  });
});

it('hands the settlement a Codex subscription turn’s thread and that thread’s count, never as the turn’s own', async () => {
  io.stdout = ndjson([
    { type: 'thread.started', thread_id: 'codex-subscription' },
    {
      type: 'item.completed',
      item: { id: 'message-1', type: 'agent_message', text: 'Done.' },
    },
    {
      type: 'turn.completed',
      usage: {
        input_tokens: 900,
        cached_input_tokens: 600,
        output_tokens: 12,
      },
    },
  ]);
  const { ctx, mutations } = makeCtx(
    'stable-selected-account-hash',
    undefined,
    // Its hold is one request at no cost, and it minted no key.
    { budgetCents: 0 },
  );

  await driveWorkflowAgentTurnImpl(ctx, { ...KEYS, harness: 'codex' });

  const spend = mutations.find((m) => m.name.endsWith(':recordSessionOpSpend'));
  expect(spend?.args).toEqual({
    sessionId: KEYS.sessionId,
    execId: KEYS.execId,
    spentCents: 0,
    conversationId: 'codex-subscription',
    streamed: {
      conversationUsage: [
        { inputTokens: 900, cachedInputTokens: 600, outputTokens: 12 },
      ],
    },
  });
  // Kept on the op row while the turn still ran, too: one that is cancelled
  // is counted from the same thread.
  expect(
    mutations.find((m) => m.args.usageConversationId !== undefined)?.args,
  ).toMatchObject({
    execId: KEYS.execId,
    usageConversationId: 'codex-subscription',
  });
  expect(settledOf(mutations)[0]?.args).toMatchObject({
    result: { errored: false, text: 'Done.' },
  });
});

describe('an errored automation agent turn', () => {
  it('settles with the conversation handle the harness announced, so the retry resumes it', async () => {
    io.stdout = ndjson([
      INIT,
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: 'Reading the engine checks…' }],
        },
      },
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'API Error: 502 upstream connect error',
        session_id: 'conv-1',
        total_cost_usd: 0.09,
        usage: { input_tokens: 1200, output_tokens: 40 },
      },
    ]);
    const { ctx, mutations } = makeCtx();
    await driveWorkflowAgentTurnImpl(ctx, KEYS);
    const settled = settledOf(mutations);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.args).toMatchObject({
      execId: KEYS.execId,
      result: {
        errored: true,
        failureCode: 'harness_error',
        agentSessionId: 'conv-1',
      },
    });
  });

  it('settles a 402 as budget_exceeded — the retry gate must not resume it', async () => {
    // Observed live: the turn's key was minted at what the org cap had
    // left; the gateway refused the 43rd call with 402, and three resumed
    // re-kicks each got a 1-cent key and died on their second call. A spend
    // refusal is money, not weather: name it, and the stepper stops.
    io.stdout = ndjson([
      INIT,
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 402,
        result:
          'API Error: 402 Model-level budget exceeded (virtual key scope): budget exceeded: 1.5618 >= 1.5100 dollars',
        session_id: 'conv-1',
        total_cost_usd: 1.56,
        usage: { input_tokens: 4_800_000, output_tokens: 97_000 },
      },
    ]);
    const { ctx, mutations } = makeCtx();
    await driveWorkflowAgentTurnImpl(ctx, KEYS);
    const settled = settledOf(mutations);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.args).toMatchObject({
      result: {
        errored: true,
        failureCode: 'budget_exceeded',
        apiErrorStatus: 402,
        reason: expect.stringMatching(
          /^the turn's spend allowance was exhausted \(API status 402\): API Error: 402/,
        ),
      },
    });
  });

  it('leaves the handle off a clean settle — nothing to resume', async () => {
    io.stdout = ndjson([
      INIT,
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: 'Done: the setup is written.' }],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done: the setup is written.',
        session_id: 'conv-1',
        total_cost_usd: 0.01,
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    ]);
    const { ctx, mutations } = makeCtx();
    await driveWorkflowAgentTurnImpl(ctx, KEYS);
    const settled = settledOf(mutations);
    expect(settled).toHaveLength(1);
    const result = settled[0]?.args.result as Record<string, unknown>;
    expect(result.errored).toBe(false);
    expect(result).not.toHaveProperty('agentSessionId');
  });
});
