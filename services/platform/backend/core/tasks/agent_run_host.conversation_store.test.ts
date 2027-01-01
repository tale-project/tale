/**
 * A project agent's workspace is kept and works task after task, and OpenCode
 * keeps every conversation of it in one file unless told otherwise: the file
 * only grew, and once it met the largest file a sandbox may write, no task of
 * that agent started any more. The REAL start and steer hosts, with only
 * external I/O replaced and a stand-in for OpenCode that does with its files
 * what the pinned version does: it finds a conversation in the file it was
 * begun in and nowhere else, and starts on none that is too large to write.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HarnessExec } from '../../../lib/harnesses/types';
import { functionRefName } from '../../../lib/shared/handlers/function-refs';

const SHARED = 'opencode.db';

const io = vi.hoisted(() => ({
  /** The conversations each file of the workspace holds, by its name. */
  files: new Map<string, string[]>(),
  /** The files that have met the largest one the sandbox may write. */
  full: new Set<string>(),
  /** What the process that ends now writes to stderr. */
  stderr: '',
  /** The turns OpenCode ran, in order: the file and the conversation. */
  turns: [] as Array<{ file: string; conversation: string; resumed: boolean }>,
  agentSessionId: undefined as string | undefined,
}));

/** `opencode run`: goes on in the conversation `-s` names, which its file
 * must hold, or begins one. Answers the conversation, or the words it ends
 * with. */
function runOpenCode(exec: HarnessExec): { ses: string } | { error: string } {
  const file = exec.env.OPENCODE_DB ?? SHARED;
  if (io.full.has(file)) {
    return {
      error:
        'Unexpected error\n\nFailed query: PRAGMA wal_checkpoint(PASSIVE)\nparams: ',
    };
  }
  const held = io.files.get(file) ?? [];
  io.files.set(file, held);
  const at = exec.argv.indexOf('-s');
  const handle = at < 0 ? undefined : exec.argv[at + 1];
  if (handle !== undefined && !held.includes(handle)) {
    return { error: 'Session not found' };
  }
  const conversation = handle ?? `ses_${file}_${held.length + 1}`;
  if (handle === undefined) held.push(conversation);
  io.turns.push({ file, conversation, resumed: handle !== undefined });
  return { ses: conversation };
}

vi.mock('../chat/external_turn_shared', async (importActual) => {
  const actual =
    await importActual<typeof import('../chat/external_turn_shared')>();
  return {
    ...actual,
    drainHarnessWindow: async (
      args: Parameters<typeof actual.drainHarnessWindow>[0],
    ) => {
      if (args.start === undefined) throw new Error('no turn to start');
      const ran = runOpenCode(args.start);
      if ('ses' in ran) {
        return {
          kind: 'running',
          text: '',
          timeline: [],
          agentSessionId: ran.ses,
        };
      }
      // A process that ends at once is drained and read as it really is.
      io.stderr = `Error: ${ran.error}\n`;
      return actual.drainHarnessWindow(args);
    },
  };
});
vi.mock('../automations/agent_host', () => ({
  liveProgressSink: () => ({ onText() {}, onTimeline() {}, async flush() {} }),
  releaseTurnKey: async () => ({ won: true }),
  stageWorkflowSkills: async () => '',
}));
vi.mock(
  '../node_only/sandbox/helpers/session_client',
  async (importActual) => ({
    ...(await importActual<
      typeof import('../node_only/sandbox/helpers/session_client')
    >()),
    drainSessionExecResilient: async (
      _sessionId: string,
      _body: unknown,
      _signal: AbortSignal,
      callbacks: { onStderr?: (chunk: string) => void },
    ) => {
      callbacks.onStderr?.(io.stderr);
      return {
        status: 'failed',
        exitCode: 1,
        durationMs: 1_800,
        stdoutBase64: '',
        stderrBase64: '',
        truncated: { stdout: false, stderr: false },
      };
    },
    sessionGetExecCheckpoint: async () => null,
    sessionPutExecCheckpoint: async () => undefined,
    sessionCancelExec: async () => true,
    sessionExecStatus: async () => ({ state: 'exited', exitCode: 0 }),
    sessionDeleteFiles: async (_: string, paths: string[]) => {
      for (const path of paths) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        io.files.delete(name);
        io.full.delete(name);
      }
      return { deleted: paths, skipped: [] };
    },
    sessionStageFiles: async () => ({ staged: [], skipped: [] }),
    sessionListFiles: async (_: string, dir: string) =>
      dir === '/agent/.runtime/home/.local/share/opencode'
        ? [...io.files.keys()].map((name) => ({
            name,
            type: 'file',
            size: 1,
            mtimeMs: 1,
          }))
        : [],
  }),
);
vi.mock('../node_only/sandbox/agent_session', () => ({
  ensureAgentSession: async () => ({ liveCreatedAt: 1000 }),
}));
vi.mock('./task_serving', () => ({
  resolveTaskServing: async () => ({
    lane: 'gateway',
    providerSlug: 'local-inference',
    modelId: 'glm-5',
  }),
}));
vi.mock('../lib/providers/resolve_vision_model', () => ({
  resolveTurnVisionModel: async () => null,
}));
vi.mock('../node_only/sandbox/gateway_provisioning', () => ({
  provisionSessionGatewayKey: async () => ({
    token: 'test-token',
    keyId: 'key-new',
    keyHash: 'hash-new',
  }),
}));
vi.mock('../node_only/sandbox/turn_equipment', () => ({
  resolveConfinedTurnEnv: async () => ({}),
  resolveTurnEquipmentEnv: async () => ({}),
}));

const { startTaskAgentTurnImpl, steerTaskAgentTurnImpl } =
  await import('./agent_run_host');

const ANSWERS: Record<string, unknown> = {
  'projects/internal_queries:getProjectAgentSkillScope': null,
  'tasks/agent_runs:getAgentLanguageContext': {
    defaultLocale: 'en',
    task: { id: 'task-1', title: 'Press kit', description: null },
  },
  'tasks/agent_runs:getTaskBriefForAgentRun': {
    title: 'Press kit',
    attachments: [],
    outputs: [],
    discussion: [],
  },
  'tasks/agent_runs:getTaskAgentRunAuthority': { confined: false },
  'sandbox/session_queries:getSessionOpAttribution': { userId: 'user-ada' },
  'governance/queries:getContextCapInternal': null,
  'governance/internal_queries:getPolicyConfigInternal': null,
};

/** One turn of the agent on `taskId`, in the one worker it has. */
async function turn(
  taskId: string,
  how: { resume?: string; steer?: true; lost?: true } = {},
): Promise<void> {
  const run = {
    status: how.steer === true ? 'running' : 'queued',
    execId: 'exec-1',
    sessionId: 'pa-scribe',
    organizationId: 'org-1',
  };
  const ctx = {
    runQuery: async (ref: unknown) => {
      const name = functionRefName(ref);
      if (name === 'tasks/agent_runs:getTaskAgentRunForDrive') return run;
      if (name === 'sandbox/session_queries:getOpSteerState') {
        return {
          status: 'running',
          finalized: false,
          agentSessionId: io.agentSessionId,
        };
      }
      if (name in ANSWERS) return ANSWERS[name];
      throw new Error(`unexpected query ${name}`);
    },
    runMutation: async (ref: unknown) => {
      const name = functionRefName(ref);
      if (name === 'tasks/agent_runs:setTaskAgentRunRunning') {
        if (how.lost !== true) return true;
        run.execId = 'exec-successor';
        return null;
      }
      if (name === 'tasks/agent_runs:rotateTaskAgentRunExec') {
        run.execId = 'exec-rotated';
        return { execId: 'exec-rotated' };
      }
      if (name === 'sandbox/session_mutations:reserveTurnBudget') {
        return { allowed: true, budgetCents: 500 };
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
  const keys = {
    organizationId: 'org-1',
    runId: 'run-1',
    taskId,
    agentId: 'scribe',
    execId: 'exec-1',
    sessionId: 'pa-scribe',
    harness: 'opencode',
    deadlineAt: Date.now() + 60_000,
    model: 'glm-5',
    modelProvider: 'local-inference',
    skills: [],
    connectors: [],
    tools: [],
    secrets: [],
  };
  if (how.steer === true) {
    await steerTaskAgentTurnImpl(
      ctx as never,
      {
        ...keys,
        feedback: 'Use the second photo.',
        author: 'Ada',
        authorId: 'user-ada',
        attempt: 0,
      } as never,
    );
  } else {
    await startTaskAgentTurnImpl(
      ctx as never,
      {
        ...keys,
        ...(how.resume !== undefined
          ? { resume: how.resume, resumeSessionCreatedAt: 1000, sweep: false }
          : {}),
      } as never,
    );
  }
  expect(console.error).not.toHaveBeenCalled();
}

beforeEach(() => {
  io.files = new Map();
  io.full = new Set();
  io.turns = [];
  io.agentSessionId = undefined;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the conversations of an agent that works task after task', () => {
  it('are kept task by task, so none fills the file another task needs [TASK-R102]', async () => {
    await turn('task-1');
    await turn('task-2');
    const [first, second] = io.turns;
    expect(first?.file).toBe('conversation-task-1.db');
    expect(second?.file).toBe('conversation-task-2.db');
    // Nothing was written to the file they used to share.
    expect(io.files.has(SHARED)).toBe(false);

    // The next run of the first task finds its own conversation again.
    await turn('task-1', { resume: first?.conversation ?? '' });
    expect(io.turns[2]).toEqual({
      file: 'conversation-task-1.db',
      conversation: first?.conversation,
      resumed: true,
    });
  });

  it('go on in the shared file where they were begun in it', async () => {
    io.files.set(SHARED, ['ses_from_before', 'ses_of_another_task']);
    await turn('task-1', { resume: 'ses_from_before' });
    expect(io.turns).toEqual([
      { file: SHARED, conversation: 'ses_from_before', resumed: true },
    ]);
    // A comment restarts that turn: still the same conversation.
    io.agentSessionId = 'ses_from_before';
    await turn('task-1', { steer: true });
    expect(io.turns[1]).toEqual(io.turns[0]);
    // A new task of the same workspace never goes there.
    await turn('task-2');
    expect(io.turns[2]?.file).toBe('conversation-task-2.db');
  });

  it.each([
    ['lost them', ['ses_of_another_task'], false],
    ['is too large to write', ['ses_from_before'], true],
  ])(
    'start afresh in a file of their own when the shared one %s',
    async (_, held, full) => {
      io.files.set(SHARED, held);
      if (full) io.full.add(SHARED);
      await turn('task-1', { resume: 'ses_from_before' });
      expect(io.turns).toEqual([
        {
          file: 'conversation-task-1.db',
          conversation: 'ses_conversation-task-1.db_1',
          resumed: false,
        },
      ]);
      // From then on the task's own file is the one that is asked.
      await turn('task-1', { resume: 'ses_conversation-task-1.db_1' });
      expect(io.turns[1]).toMatchObject({
        file: 'conversation-task-1.db',
        resumed: true,
      });
    },
  );

  it('start afresh in an empty file once one task alone has filled its own [TASK-R102]', async () => {
    await turn('task-1');
    const full = io.turns[0]?.conversation ?? '';
    // A limit lower than the size a turn still goes on in: only the failed
    // start tells.
    io.full.add('conversation-task-1.db');
    await turn('task-1', { resume: full });
    expect(io.turns[1]).toMatchObject({
      file: 'conversation-task-1.db',
      resumed: false,
    });
    expect(io.files.get('conversation-task-1.db')).toHaveLength(1);
  });

  it('leave one file of a standing role that begins a new one 48 times a day [TASK-R112]', async () => {
    await turn('task-other');
    for (let start = 0; start < 48; start += 1) {
      await turn('task-role');
      // What OpenCode's database keeps beside it while it runs.
      io.files.set('conversation-task-role.db-wal', []);
      io.files.set('conversation-task-role.db-shm', []);
    }
    const ofTheRole = io.turns.filter((ran) => ran.file.includes('task-role'));
    expect(ofTheRole).toHaveLength(48);
    expect(ofTheRole.every((ran) => !ran.resumed)).toBe(true);
    // The last conversation, in the one file of the role; the other task's
    // is where it was.
    expect(io.files.get('conversation-task-role.db')).toHaveLength(1);
    expect([...io.files.keys()].sort()).toEqual([
      'conversation-task-other.db',
      'conversation-task-role.db',
      'conversation-task-role.db-shm',
      'conversation-task-role.db-wal',
    ]);
  });

  it('are not cleared by a start that lost its run to a later one [TASK-R102]', async () => {
    // The later start's turn already works in the task's file.
    await turn('task-1');
    const held = [...(io.files.get('conversation-task-1.db') ?? [])];
    await turn('task-1', { lost: true });
    expect(io.turns).toHaveLength(1);
    expect(io.files.get('conversation-task-1.db')).toEqual(held);
  });

  it('survive a comment that restarts the turn [TASK-R102]', async () => {
    await turn('task-1');
    io.agentSessionId = io.turns[0]?.conversation;
    await turn('task-1', { steer: true });
    expect(io.turns[1]).toEqual({
      file: 'conversation-task-1.db',
      conversation: io.turns[0]?.conversation,
      resumed: true,
    });
  });
});
