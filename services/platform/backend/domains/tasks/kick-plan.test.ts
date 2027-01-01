/**
 * The kick-time start plan over PG: the resume DECISION is the reused pure
 * core (`task_kick_resume.test.ts` owns it); what this locks is the row walk
 * around it — above all that the predecessor exec travels to the start
 * whether or not its conversation is resumed. A harness switch starts a
 * fresh conversation, but the old CLI can still be alive (a drain that died
 * on a transport failure settled its run with the process running), and the
 * start must reap it before launching beside it. And which starts of a
 * standing role's task are its next piece of work, read off the run rows, the
 * project's dispatch and the reviews of the task.
 */

import { describe, expect, it } from 'vitest';

import { resolveTaskKickStartArgs } from './kick-plan.ts';

interface RunRow {
  id: string;
  projectId: string;
  trigger: string | null;
  status: string;
  agentId: string;
  harness: string;
  sessionId: string;
  execId: string;
  agentSessionId: string | null;
  sessionCreatedAt: number | null;
  startedAt: number;
  brokerTokenHash: string | null;
  apiErrorStatus: number | null;
  failureCode: string | null;
  launchedAt: number | null;
  settledAt: number | null;
}

/** A tagged-template stand-in for `postgres`, keyed by the table a query
 * reads: the live session row, the task's newest-first run rows, and the
 * per-run op row fallback for rows predating the handle stamp. A fixture that
 * names no standing roles refuses the reads only their tasks need. */
function fakeSql(fixture: {
  liveSession?: { createdAt: number };
  runs: RunRow[];
  ops?: Record<string, { agentSessionId: string | null }>;
  /** The tasks of the project's standing roles. */
  roleTasks?: string[];
  /** The runs that carry the answer to a review of the task, by what it
   * answers. */
  answers?: Array<{ question: string | null; repair: string | null }>;
}) {
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?');
    if (query.includes('FROM app.sandbox_sessions')) {
      return fixture.liveSession === undefined ? [] : [fixture.liveSession];
    }
    if (query.includes('FROM app.project_agent_runs')) return fixture.runs;
    if (query.includes('FROM app.sandbox_session_ops')) {
      const execId = String(values[1]);
      const op = fixture.ops?.[execId];
      return op === undefined ? [] : [op];
    }
    if (
      fixture.roleTasks !== undefined &&
      query.includes('FROM app.project_dispatch')
    ) {
      return [
        {
          updatedAt: 1,
          updatedBy: 'ada',
          config: {
            enabled: true,
            agents: ['alice'],
            maxConcurrentRuns: 1,
            statuses: ['todo'],
            assignment: 'pool',
            standingRoles: fixture.roleTasks.map((taskId, index) => ({
              key: `role-${index}`,
              taskId,
              agentId: 'alice',
              cron: '0,30 * * * *',
              timezone: 'Europe/Zurich',
            })),
          },
        },
      ];
    }
    if (fixture.answers !== undefined && query.includes('FROM app.approvals')) {
      return fixture.answers;
    }
    throw new Error(`unexpected query: ${query}`);
  };
  return sql as never;
}

const KICK = {
  organizationId: 'org-1',
  taskId: 'task-1',
  agentId: 'alice',
  sessionId: 'pa-alice',
};

function run(overrides: Partial<RunRow>): RunRow {
  return {
    id: 'run-old',
    projectId: 'project-1',
    trigger: 'manual',
    status: 'failed',
    agentId: 'alice',
    harness: 'claude-code',
    sessionId: 'pa-alice',
    execId: 'exec-old',
    agentSessionId: 'conv-claude-old',
    sessionCreatedAt: 1000,
    startedAt: 2000,
    brokerTokenHash: null,
    apiErrorStatus: null,
    failureCode: null,
    launchedAt: 2100,
    settledAt: 3000,
    ...overrides,
  };
}

/** A failed run the broker's refresh cut: a 401 on a brokered turn. */
function rotated(overrides: Partial<RunRow>): RunRow {
  return run({
    failureCode: 'credential_rotated',
    apiErrorStatus: 401,
    ...overrides,
  });
}

describe('the next start of a standing role’s task', () => {
  const ROLE = { ...KICK, harness: 'claude-code' };
  /** The run being started, and the one before it: an occurrence that ended
   * well, in a conversation that could go on. */
  const starting = (trigger: string) =>
    run({
      id: 'run-new',
      status: 'queued',
      execId: 'exec-new',
      agentSessionId: null,
      launchedAt: null,
      settledAt: null,
      trigger,
    });
  const occurrence = (overrides: Partial<RunRow> = {}) =>
    run({ status: 'settled', trigger: 'dispatch', ...overrides });
  const plan = (
    runs: RunRow[],
    fixture: Partial<Parameters<typeof fakeSql>[0]> = {},
  ) =>
    resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs,
        ops: {},
        roleTasks: ['task-1'],
        answers: [],
        ...fixture,
      }),
      ROLE,
    );

  it.each(['dispatch', 'delegated', 'automation'])(
    'begins a new conversation when nobody made it by hand (%s), and still reaps the last process [TASK-R112]',
    async (trigger) => {
      expect(await plan([starting(trigger), occurrence()])).toEqual({
        predecessorExecId: 'exec-old',
        sweep: true,
        inspectNote: false,
      });
    },
  );

  it('keeps what a failed occurrence left unpublished [TASK-R112]', async () => {
    expect(
      await plan([starting('dispatch'), occurrence({ status: 'failed' })]),
    ).toEqual({
      predecessorExecId: 'exec-old',
      sweep: false,
      inspectNote: true,
    });
  });

  it.each(['auto_retry', 'manual', 'mention'])(
    'goes on in the occurrence’s own conversation for a retry and for a person (%s), asking nothing more [TASK-R112]',
    async (trigger) => {
      const { resume } = await plan(
        [starting(trigger), occurrence({ status: 'failed' })],
        { roleTasks: undefined, answers: undefined },
      );
      expect(resume).toBe('conv-claude-old');
    },
  );

  it.each([
    ['the answer to its question', { question: 'run-new', repair: null }],
    ['the repair of its result', { question: null, repair: 'run-new' }],
  ])(
    'goes on in the conversation that asked when another agent brings %s [TASK-R112]',
    async (_, answer) => {
      const { resume } = await plan([starting('delegated'), occurrence()], {
        answers: [answer],
      });
      expect(resume).toBe('conv-claude-old');
    },
  );

  it.each(['dispatch', 'delegated', 'automation'])(
    'goes on as before on a task that is no standing role’s (%s) [TASK-R112]',
    async (trigger) => {
      const { resume } = await plan([starting(trigger), occurrence()], {
        roleTasks: ['task-of-the-role'],
      });
      expect(resume).toBe('conv-claude-old');
    },
  );

  it.each(['auto_retry', 'manual'])(
    'does not go back to the occurrence before when the last one never launched (%s) [TASK-R112]',
    async (trigger) => {
      // The broker had no account free: the occurrence died before its
      // harness started, and this start takes it up.
      const neverLaunched = occurrence({
        id: 'run-dead',
        status: 'failed',
        execId: 'exec-dead',
        agentSessionId: null,
        launchedAt: null,
        failureCode: 'credential_cooldown',
      });
      expect(
        await plan([starting(trigger), neverLaunched, occurrence()]),
      ).toMatchObject({ predecessorExecId: 'exec-old', sweep: true });
      expect(
        (await plan([starting(trigger), neverLaunched, occurrence()])).resume,
      ).toBeUndefined();
      // Once it did launch, its conversation is the one that goes on.
      const launched = { ...neverLaunched, agentSessionId: 'conv-of-today' };
      expect(
        (await plan([starting(trigger), launched, occurrence()])).resume,
      ).toBe('conv-of-today');
    },
  );

  it('asks nothing about the roles for a first start', async () => {
    expect(
      await plan([starting('dispatch')], {
        roleTasks: undefined,
        answers: undefined,
      }),
    ).toEqual({ sweep: true, inspectNote: false });
  });
});

describe('resolveTaskKickStartArgs', () => {
  it('carries the predecessor exec across a harness switch (no resume)', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({ liveSession: { createdAt: 1000 }, runs: [run({})] }),
      { ...KICK, harness: 'codex' },
    );

    // A foreign CLI cannot continue the conversation — fresh, keeping the
    // failed predecessor's box — but its process is still this session's
    // to reap.
    expect(plan.resume).toBeUndefined();
    expect(plan.sweep).toBe(false);
    expect(plan.inspectNote).toBe(true);
    expect(plan.predecessorExecId).toBe('exec-old');
  });

  it('carries the predecessor exec alongside a same-harness resume', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [run({ status: 'settled' })],
      }),
      { ...KICK, harness: 'claude-code' },
    );

    expect(plan).toEqual({
      resume: 'conv-claude-old',
      resumeSessionCreatedAt: 1000,
      resumeDiscussionSince: 2000,
      predecessorExecId: 'exec-old',
      sweep: true,
      inspectNote: false,
    });
  });

  it('never reaps another session’s exec', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        // A run of another agent — its box and process live elsewhere.
        runs: [run({ agentId: 'bob', sessionId: 'pa-bob' })],
      }),
      { ...KICK, harness: 'claude-code' },
    );

    expect(plan.predecessorExecId).toBeUndefined();
    expect(plan.resume).toBeUndefined();
    expect(plan.sweep).toBe(true);
  });

  it('skips a predecessor that never launched an exec', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [
          // Died before the harness announced a conversation, and no op
          // row: never launched — the walk looks further back.
          run({ execId: 'exec-dead', agentSessionId: null }),
          run({ status: 'settled', execId: 'exec-older' }),
        ],
        ops: {},
      }),
      { ...KICK, harness: 'claude-code' },
    );

    expect(plan.predecessorExecId).toBe('exec-older');
    expect(plan.resume).toBe('conv-claude-old');
  });

  it('resumes a credential rotation on the same account pool, burning only real failures', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [
          // The retry being started.
          run({ status: 'queued', execId: 'exec-new', agentSessionId: null }),
          rotated({
            execId: 'exec-rotated',
            agentSessionId: 'conv-rotated',
            brokerTokenHash: 'account-a',
          }),
          run({ execId: 'exec-crashed', brokerTokenHash: 'account-b' }),
        ],
      }),
      { ...KICK, harness: 'claude-code' },
    );

    // The conversation continues, and the account whose token was refreshed
    // under it stays in the pool; the one that crashed is stepped past.
    expect(plan.resume).toBe('conv-rotated');
    expect(plan.predecessorExecId).toBe('exec-rotated');
    expect(plan.excludeBrokerTokenHashes).toEqual(['account-b']);
  });

  it('keeps a model-capacity account eligible without forgiving other failed accounts', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [
          run({
            failureCode: 'model_capacity',
            harness: 'codex',
            brokerTokenHash: 'capacity-account',
          }),
          run({
            failureCode: 'harness_error',
            apiErrorStatus: 429,
            brokerTokenHash: 'limited-account',
          }),
        ],
      }),
      { ...KICK, harness: 'codex' },
    );
    expect(plan.excludeBrokerTokenHashes).toEqual(['limited-account']);
    expect(plan.predecessorExecId).toBe('exec-old');
    expect(plan.resume).toBe('conv-claude-old');
  });

  it('keeps the account of a restart that found no sandbox room eligible, and steps past one whose restart broke', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [
          // The comment's restart was refused for room under its new exec;
          // the conversation it would have continued is the run's own.
          run({
            failureCode: 'sandbox_capacity',
            execId: 'exec-restart',
            brokerTokenHash: 'roomless-account',
          }),
          run({
            failureCode: 'steer_restart_failed',
            brokerTokenHash: 'broken-account',
          }),
        ],
      }),
      { ...KICK, harness: 'claude-code' },
    );
    expect(plan.excludeBrokerTokenHashes).toEqual(['broken-account']);
    expect(plan.predecessorExecId).toBe('exec-restart');
    expect(plan.resume).toBe('conv-claude-old');
  });

  it('burns the account on the third rotation in a row', async () => {
    const plan = await resolveTaskKickStartArgs(
      fakeSql({
        liveSession: { createdAt: 1000 },
        runs: [
          rotated({ execId: 'exec-3', brokerTokenHash: 'account-c' }),
          rotated({ execId: 'exec-2', brokerTokenHash: 'account-b' }),
          rotated({ execId: 'exec-1', brokerTokenHash: 'account-a' }),
        ],
      }),
      { ...KICK, harness: 'claude-code' },
    );

    // The first two stay free; the third takes the ordinary path.
    expect(plan.excludeBrokerTokenHashes).toEqual(['account-c']);
  });

  it('plans a first start with nothing to reap', async () => {
    const plan = await resolveTaskKickStartArgs(fakeSql({ runs: [] }), {
      ...KICK,
      harness: 'claude-code',
    });

    expect(plan).toEqual({ sweep: true, inspectNote: false });
  });
});
