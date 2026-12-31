// @vitest-environment node

/**
 * The agent steps of one automation run share a workspace, and OpenCode keeps
 * every conversation of a workspace in one file unless told otherwise. Each
 * step's conversations are in a file of their own: its automatic retry and
 * the turn an answer resumes open the file the step's first turn began in,
 * through the REAL hosts, with only external I/O replaced.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { functionRefName } from '../../../lib/shared/handlers/function-refs';
import type { ActionCtx } from '../lib/ctx';

const io = vi.hoisted(() => ({
  /** The names OpenCode's data folder lists. */
  names: [] as string[],
  starts: [] as Array<{ argv: string[]; env: Record<string, string> }>,
}));

vi.mock('../chat/external_turn_shared', async (importActual) => ({
  ...(await importActual<typeof import('../chat/external_turn_shared')>()),
  drainHarnessWindow: async (args: {
    start: { argv: string[]; env: Record<string, string> };
  }) => {
    io.starts.push(args.start);
    return { kind: 'running', text: '', timeline: [] };
  },
}));
vi.mock(
  '../node_only/sandbox/helpers/session_client',
  async (importActual) => ({
    ...(await importActual<
      typeof import('../node_only/sandbox/helpers/session_client')
    >()),
    sessionListFiles: async () =>
      io.names.map((name) => ({ name, type: 'file', size: 1, mtimeMs: 1 })),
    sessionDeleteFiles: async (_: string, paths: string[]) => ({
      deleted: paths,
      skipped: [],
    }),
  }),
);
vi.mock('../lib/providers/agent_serving', () => ({
  resolveWorkflowAgentServing: async () => ({
    lane: 'gateway',
    providerSlug: 'local-inference',
    modelId: 'glm-5',
  }),
}));
vi.mock('../lib/providers/resolve_vision_model', () => ({
  resolveTurnVisionModel: async () => null,
}));
vi.mock('../node_only/sandbox/agent_session', () => ({
  ensureAgentSession: async () => ({ liveCreatedAt: 1000 }),
}));
vi.mock('../node_only/sandbox/gateway_provisioning', () => ({
  provisionSessionGatewayKey: async () => ({
    token: 'test-token',
    keyId: 'key-new',
    keyHash: 'hash-new',
  }),
}));
vi.mock('../node_only/sandbox/turn_equipment', () => ({
  resolveTurnEquipmentEnv: async () => ({}),
}));

const { resumeWorkflowAgentTurnWithAnswerImpl, startWorkflowAgentTurnImpl } =
  await import('./agent_host');

const PROMPT = 'Book the synthetic invoice.';

function makeCtx(nodeId: string): ActionCtx {
  const cursor = {
    status: 'waiting',
    cursor: {
      node: nodeId,
      agent: {
        execId: 'exec-asking',
        sessionId: 'wf-run-1',
        deadlineAt: Date.now() + 60_000,
        providerSlug: 'local-inference',
        gatewayModel: 'local-inference-org-1/glm-5',
        harness: 'opencode',
        input: { model: 'glm-5', prompt: PROMPT },
      },
    },
  };
  const answers: Record<string, unknown> = {
    'automations/queries:getRunLanguageContext': {
      defaultLocale: 'en',
      task: null,
    },
    'automations/queries:getRunProjectId': null,
    'automations/human_asks:listAnsweredAsksForNode': [
      { question: 'Which cost centre?', answer: 'Cost centre 4711.' },
    ],
    'automations/human_asks:getAskForResume': {
      _id: 'ask-1',
      runId: 'run-1',
      nodeId,
      execId: 'exec-asking',
      question: 'Which cost centre?',
      expiresAt: Date.now() + 60_000,
      status: 'answered',
      answer: 'Cost centre 4711.',
      agentSessionId: 'ses_asking',
    },
    'sandbox/session_queries:getSessionOpAttribution': { userId: 'user-ada' },
    'governance/queries:getContextCapInternal': null,
    'governance/internal_queries:getPolicyConfigInternal': null,
  };
  return {
    runQuery: async (ref: unknown) => {
      const name = functionRefName(ref);
      if (name === 'automations/queries:readAgentCursor') return cursor;
      if (name in answers) return answers[name];
      throw new Error(`unexpected query ${name}`);
    },
    runMutation: async (ref: unknown, args: Record<string, unknown>) => {
      const name = functionRefName(ref);
      if (name === 'sandbox/session_mutations:reserveTurnBudget') {
        return { allowed: true, budgetCents: 500 };
      }
      if (name === 'automations/human_asks:retargetAgentCursor') {
        Object.assign(cursor.cursor.agent, { execId: args.toExecId });
        return { retargeted: true };
      }
      return null;
    },
    runAction: async (ref: unknown) => {
      throw new Error(`unexpected action ${functionRefName(ref)}`);
    },
    scheduler: { runAfter: async () => 'job' },
  } as unknown as ActionCtx;
}

/** One turn of the step: its first, or an automatic retry of a conversation. */
async function start(nodeId: string, retryOf?: string) {
  await startWorkflowAgentTurnImpl(makeCtx(nodeId), {
    organizationId: 'org-1',
    runId: 'run-1',
    nodeId,
    execId: 'exec-asking',
    sessionId: 'wf-run-1',
    harness: 'opencode',
    lane: 'gateway',
    providerSlug: 'local-inference',
    modelId: 'glm-5',
    gatewayModel: 'local-inference-org-1/glm-5',
    ...(retryOf !== undefined
      ? {
          resume: {
            agentSessionId: retryOf,
            reason: 'the provider cut the stream',
          },
        }
      : {}),
    deadlineAt: Date.now() + 60_000,
    request: { model: 'glm-5', prompt: PROMPT },
  } as never);
  expect(console.error).not.toHaveBeenCalled();
  return io.starts.at(-1);
}

beforeEach(() => {
  io.names = [];
  io.starts = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the conversations of an automation run’s agent steps', () => {
  it('are kept step by step, inside a repeated subautomation too', async () => {
    const steps = ['book', 'check', 'review[0:1]/book', 'review[1:1]/book'];
    const files: Array<string | undefined> = [];
    for (const step of steps) files.push((await start(step))?.env.OPENCODE_DB);
    expect(files[0]).toBe('conversation-book.db');
    expect(new Set(files).size).toBe(steps.length);
    expect(files).not.toContain(undefined);
  });

  it('are found again by the step’s automatic retry', async () => {
    io.names = ['opencode.db', 'conversation-book.db'];
    const retry = await start('book', 'ses_first');
    expect(retry?.env.OPENCODE_DB).toBe('conversation-book.db');
    expect(retry?.argv).toContain('ses_first');
  });

  it('go on in the shared file where they were begun in it', async () => {
    io.names = ['opencode.db'];
    const retry = await start('book', 'ses_first');
    expect(retry?.env).not.toHaveProperty('OPENCODE_DB');
    expect(retry?.argv).toContain('ses_first');
  });

  it('start over with the step’s own prompt when no file holds them', async () => {
    const retry = await start('book', 'ses_first');
    expect(retry?.env.OPENCODE_DB).toBe('conversation-book.db');
    expect(retry?.argv).not.toContain('-s');
    expect(retry?.argv.at(-1)).toContain(PROMPT);
  });

  it.each([
    [['opencode.db', 'conversation-book.db'], 'conversation-book.db', true],
    [['opencode.db'], undefined, true],
    [[], 'conversation-book.db', false],
  ])(
    'are found again by the turn an answer resumes: %j',
    async (names, file, resumed) => {
      io.names = names;
      await resumeWorkflowAgentTurnWithAnswerImpl(makeCtx('book'), {
        organizationId: 'org-1',
        askId: 'ask-1',
      } as never);
      expect(console.error).not.toHaveBeenCalled();
      const [exec] = io.starts;
      expect(exec?.env.OPENCODE_DB).toBe(file);
      expect(exec?.argv.includes('ses_asking')).toBe(resumed);
      // A turn that starts over is told its assignment beside the answer.
      expect(exec?.argv.at(-1)).toContain('Cost centre 4711.');
      expect(exec?.argv.at(-1)?.includes(PROMPT)).toBe(!resumed);
    },
  );
});
