// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { functionRefName } from '../../../../lib/shared/handlers/function-refs';
import { ensureAgentSession, type AgentSessionOwner } from './agent_session';
import {
  SessionDuplicateError,
  SessionNotFoundError,
  SpawnerBusyError,
} from './helpers/session_client';

const runtime = vi.hoisted(() => ({
  sessionCreate: vi.fn(),
  sessionAcquire: vi.fn(),
  sessionStopIfIdle: vi.fn(),
}));
vi.mock('./helpers/session_client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers/session_client')>()),
  ...runtime,
}));

interface Scenario {
  owner: AgentSessionOwner;
  ownerId: string;
  /** What else the owner lookup names: a project agent owns more than one
   * workspace, so its row is found by session id too. */
  lookup: Record<string, string>;
  createdBy: string;
  release: string;
  releaseArgs: Record<string, string>;
}

const scenarios: Scenario[] = [
  {
    owner: { type: 'project_agent', agentId: 'agent_1' },
    ownerId: 'agent_1',
    lookup: { sessionId: 'session_1' },
    createdBy: 'system:task-agent',
    release: 'releaseProjectAgentSessionSlot',
    releaseArgs: { organizationId: 'org_1', agentId: 'agent_1' },
  },
  {
    owner: { type: 'workflow_run', runId: 'run_1' },
    ownerId: 'run_1:@workflow',
    lookup: {},
    createdBy: 'system:automation',
    release: 'hibernateAutomationScopedSession',
    releaseArgs: { executionId: 'run_1' },
  },
];

function fixture(
  scenario: Scenario,
  existing: { status: string; createdAt: number; profile?: unknown } | null,
  failMutation?: string,
) {
  const events: string[] = [];
  const mutationError = new Error('admission or release failed');
  const ctx = {
    runQuery: vi.fn(async () => existing),
    runMutation: vi.fn(
      async (ref: unknown, _args: unknown): Promise<string | boolean> => {
        const name = functionRefName(ref).split(':')[1];
        events.push(name ?? 'unknown');
        if (name === failMutation) throw mutationError;
        return 'row_1';
      },
    ),
  };
  runtime.sessionCreate.mockImplementation(async () => {
    events.push('create');
  });
  runtime.sessionStopIfIdle.mockImplementation(async () => {
    events.push('stop');
    return { stopped: true, busy: false, workspaceKept: true };
  });
  return {
    ctx,
    events,
    mutationError,
    ensure: () =>
      ensureAgentSession(ctx, {
        organizationId: 'org_1',
        sessionId: 'session_1',
        owner: scenario.owner,
      }),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('SANDBOX_AGENT_PROFILE', undefined);
  runtime.sessionAcquire.mockResolvedValue(true);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => vi.unstubAllEnvs());

describe.each(scenarios)('ensureAgentSession ($owner.type)', (scenario) => {
  it('uses the light profile for fresh workspaces and preserves it on recreation', async () => {
    vi.stubEnv('SANDBOX_AGENT_PROFILE', 'agent-light');
    const fresh = fixture(scenario, null);
    await fresh.ensure();
    expect(runtime.sessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ profile: 'agent-light' }),
    );
    expect(fresh.ctx.runMutation).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ profile: 'agent-light' }),
    );
    vi.stubEnv('SANDBOX_AGENT_PROFILE', 'agent');
    const resumed = fixture(scenario, {
      status: 'stopped',
      createdAt: 123,
      profile: 'agent-light',
    });
    runtime.sessionAcquire.mockResolvedValue(false);
    await resumed.ensure();
    expect(runtime.sessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ profile: 'agent-light' }),
    );
  });

  it('reuses a live session with its existing incarnation and no new slot', async () => {
    const f = fixture(scenario, { status: 'active', createdAt: 123 });

    await expect(f.ensure()).resolves.toEqual({ liveCreatedAt: 123 });

    expect(f.ctx.runQuery).toHaveBeenCalledWith(expect.anything(), {
      ownerType: scenario.owner.type,
      ownerId: scenario.ownerId,
      ...scenario.lookup,
    });
    expect(runtime.sessionAcquire).toHaveBeenCalledWith('session_1');
    expect(f.events).toEqual(['resumeSessionSlotWithCapCheck']);
    expect(runtime.sessionCreate).not.toHaveBeenCalled();
  });

  it('re-admits a released slot even when its compute is still warm', async () => {
    const f = fixture(scenario, { status: 'stopped', createdAt: 123 });

    await expect(f.ensure()).resolves.toEqual({ liveCreatedAt: 123 });

    expect(f.events).toEqual(['resumeSessionSlotWithCapCheck']);
    expect(f.ctx.runMutation).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      sessionId: 'session_1',
    });
    expect(runtime.sessionCreate).not.toHaveBeenCalled();
  });

  it('does not acquire compute if its allocation disappeared after the owner lookup', async () => {
    const f = fixture(scenario, { status: 'active', createdAt: 123 });
    f.ctx.runMutation.mockResolvedValueOnce(false);

    await expect(f.ensure()).rejects.toThrow('allocation');

    expect(runtime.sessionAcquire).not.toHaveBeenCalled();
    expect(runtime.sessionCreate).not.toHaveBeenCalled();
  });

  it('reserves quota before recreating compute and preserves the workspace incarnation', async () => {
    const f = fixture(scenario, { status: 'stopped', createdAt: 123 });
    runtime.sessionAcquire.mockResolvedValue(false);

    await expect(f.ensure()).resolves.toEqual({ liveCreatedAt: 123 });

    expect(f.events).toEqual(['resumeSessionSlotWithCapCheck', 'create']);
    // Agent and workflow workspaces may start on a connected device.
    expect(runtime.sessionCreate).toHaveBeenCalledWith({
      organizationId: 'org_1',
      sessionId: 'session_1',
      profile: 'agent',
      placement: 'device',
      workload: scenario.owner.type === 'workflow_run' ? 'workflow' : 'project',
    });
  });

  it.each([true, false])(
    'a full organization refuses before provisioning (warm=%s) [SBX-R8]',
    async (warm) => {
      const f = fixture(
        scenario,
        { status: 'stopped', createdAt: 123 },
        'resumeSessionSlotWithCapCheck',
      );
      runtime.sessionAcquire.mockResolvedValue(warm);

      await expect(f.ensure()).rejects.toBe(f.mutationError);

      expect(f.events).toEqual(['resumeSessionSlotWithCapCheck']);
      expect(runtime.sessionCreate).not.toHaveBeenCalled();
      expect(runtime.sessionAcquire).not.toHaveBeenCalled();
    },
  );

  // The rollback asks for the owner's release; while this turn's run row is
  // still live the release's own guard defers it to the settle, which runs
  // after the run is marked failed.
  it('asks for the slot release without recreating compute when acquisition is unknown', async () => {
    const f = fixture(scenario, { status: 'active', createdAt: 123 });
    const error = new Error('spawner unreachable');
    runtime.sessionAcquire.mockRejectedValue(error);

    await expect(f.ensure()).rejects.toBe(error);

    expect(f.events).toEqual([
      'resumeSessionSlotWithCapCheck',
      scenario.release,
    ]);
    expect(runtime.sessionCreate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'failed resume releases only the owner slot and preserves the original error (release fails=%s)',
    async (releaseFails) => {
      const f = fixture(
        scenario,
        { status: 'stopped', createdAt: 123 },
        releaseFails ? scenario.release : undefined,
      );
      runtime.sessionAcquire.mockResolvedValue(false);
      const error = new Error('container create failed');
      runtime.sessionCreate.mockRejectedValue(error);

      await expect(f.ensure()).rejects.toBe(error);

      expect(f.events).toEqual([
        'resumeSessionSlotWithCapCheck',
        scenario.release,
      ]);
      expect(f.ctx.runMutation).toHaveBeenLastCalledWith(
        expect.anything(),
        scenario.releaseArgs,
      );
      // The standing workspace is the incarnation's state: a failed resume
      // releases the slot and never destroys it.
      expect(runtime.sessionStopIfIdle).not.toHaveBeenCalled();
    },
  );

  it('adopts a concurrent runtime without releasing its existing incarnation', async () => {
    const f = fixture(scenario, { status: 'stopped', createdAt: 123 });
    runtime.sessionAcquire.mockResolvedValueOnce(false).mockResolvedValue(true);
    runtime.sessionCreate.mockRejectedValue(
      new SessionDuplicateError('session_1'),
    );

    await expect(f.ensure()).resolves.toEqual({ liveCreatedAt: 123 });

    expect(f.events).toEqual(['resumeSessionSlotWithCapCheck']);
  });

  it.each([false, true])(
    'a fresh row reserves before create and cannot resume an old conversation (adopt=%s)',
    async (adopt) => {
      const f = fixture(scenario, null);
      if (adopt) {
        runtime.sessionCreate.mockImplementation(async () => {
          f.events.push('create');
          throw new SessionDuplicateError('session_1');
        });
      }

      await expect(f.ensure()).resolves.toEqual({ liveCreatedAt: undefined });

      expect(f.events).toEqual([
        'reserveSessionSlotAndInsert',
        'create',
        'setSessionStatus',
      ]);
      expect(f.ctx.runMutation).toHaveBeenNthCalledWith(1, expect.anything(), {
        organizationId: 'org_1',
        sessionId: 'session_1',
        profile: 'agent',
        ownerType: scenario.owner.type,
        ownerId: scenario.ownerId,
        createdBy: scenario.createdBy,
      });
      expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
        rowId: 'row_1',
        status: 'active',
      });
      expect(runtime.sessionAcquire).toHaveBeenCalledTimes(adopt ? 1 : 0);
      expect(runtime.sessionStopIfIdle).not.toHaveBeenCalled();
    },
  );

  it('does not provision a fresh session when its slot reservation fails', async () => {
    const f = fixture(scenario, null, 'reserveSessionSlotAndInsert');

    await expect(f.ensure()).rejects.toBe(f.mutationError);

    expect(runtime.sessionCreate).not.toHaveBeenCalled();
    expect(runtime.sessionStopIfIdle).not.toHaveBeenCalled();
  });

  it('marks a failed fresh create as failed instead of leaving its quota occupied', async () => {
    const f = fixture(scenario, null);
    const error = new Error('container create failed');
    runtime.sessionCreate.mockRejectedValue(error);

    await expect(f.ensure()).rejects.toBe(error);

    expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
      rowId: 'row_1',
      status: 'failed',
    });
    expect(f.events).toEqual([
      'reserveSessionSlotAndInsert',
      'stop',
      'setSessionStatus',
    ]);
  });

  // A refused create (429: the host is full, or short of memory) made
  // nothing to stop.
  it('a create the sandbox host refused stops nothing, and the row reads failed', async () => {
    const f = fixture(scenario, null);
    const error = new SpawnerBusyError(15_000);
    runtime.sessionCreate.mockImplementation(async () => {
      f.events.push('create');
      throw error;
    });

    await expect(f.ensure()).rejects.toBe(error);

    expect(runtime.sessionStopIfIdle).not.toHaveBeenCalled();
    expect(f.events).toEqual([
      'reserveSessionSlotAndInsert',
      'create',
      'setSessionStatus',
    ]);
    // Settled as collected: the COLLECT pass would otherwise run the very
    // stop this skipped once the row's grace had passed.
    expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
      rowId: 'row_1',
      status: 'failed',
      collected: true,
    });
  });

  // A create the spawner had started, then failed, left its container in
  // Docker state `created` with no owner to remove it. The stop releases that
  // compute and keeps the workspace: the id may name one preserved for the
  // owner's next turn (its last container lost to a reboot or the OOM killer).
  it('stops what a created-then-failed session left spawner-side, keeping its workspace, before its row reads failed [SBX-R17]', async () => {
    const f = fixture(scenario, null);
    const error = new Error('runnerd did not become ready');
    runtime.sessionCreate.mockImplementation(async () => {
      f.events.push('create');
      throw error;
    });

    await expect(f.ensure()).rejects.toBe(error);

    expect(runtime.sessionStopIfIdle).toHaveBeenCalledTimes(1);
    expect(runtime.sessionStopIfIdle).toHaveBeenCalledWith('session_1');
    // While the row is still `creating` it holds the owner's slot, so no
    // fresh create of the same id can start under the stop.
    expect(f.events).toEqual([
      'reserveSessionSlotAndInsert',
      'create',
      'stop',
      'setSessionStatus',
    ]);
    expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
      rowId: 'row_1',
      status: 'failed',
    });
  });

  it('stops an adopted orphan that turned out to be gone', async () => {
    const f = fixture(scenario, null);
    runtime.sessionCreate.mockImplementation(async () => {
      f.events.push('create');
      throw new SessionDuplicateError('session_1');
    });
    runtime.sessionAcquire.mockResolvedValue(false);

    await expect(f.ensure()).rejects.toBeInstanceOf(SessionNotFoundError);

    expect(runtime.sessionStopIfIdle).toHaveBeenCalledWith('session_1');
    expect(f.events).toEqual([
      'reserveSessionSlotAndInsert',
      'create',
      'stop',
      'setSessionStatus',
    ]);
  });

  it('a stop that fails is logged, never thrown: the row still reads failed and the create error survives', async () => {
    const f = fixture(scenario, null);
    const error = new Error('container create failed');
    runtime.sessionCreate.mockRejectedValue(error);
    const stopError = new Error('sandbox session stop failed (502)');
    runtime.sessionStopIfIdle.mockRejectedValue(stopError);

    await expect(f.ensure()).rejects.toBe(error);

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('stop after failed create of session_1'),
      stopError,
    );
    expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
      rowId: 'row_1',
      status: 'failed',
    });
  });

  // A sibling turn of the same owner can resume the still-`creating` row and
  // create or adopt the session itself: this turn's failure must never kill
  // the exec that turn is running.
  it('leaves a session a sibling turn is executing in, and still reads failed', async () => {
    const f = fixture(scenario, null);
    const error = new Error('runnerd did not become ready');
    runtime.sessionCreate.mockRejectedValue(error);
    runtime.sessionStopIfIdle.mockResolvedValue({
      stopped: false,
      busy: true,
      workspaceKept: true,
    });

    await expect(f.ensure()).rejects.toBe(error);

    expect(runtime.sessionStopIfIdle).toHaveBeenCalledWith('session_1');
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("runs a sibling turn's exec"),
    );
    expect(f.ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), {
      rowId: 'row_1',
      status: 'failed',
    });
  });
});

describe('ensureAgentSession — the harness names the session', () => {
  it('reserves a fresh session under the harness it will run, so the metrics can name it', async () => {
    const f = fixture(scenarios[0]!, null);
    await ensureAgentSession(f.ctx, {
      organizationId: 'org_1',
      sessionId: 'session_1',
      owner: scenarios[0]!.owner,
      agentKind: 'claude-code',
    });
    const reserve = f.ctx.runMutation.mock.calls.find(
      ([ref]) =>
        functionRefName(ref).split(':')[1] === 'reserveSessionSlotAndInsert',
    );
    expect(reserve?.[1]).toMatchObject({
      sessionId: 'session_1',
      agentKind: 'claude-code',
    });
  });

  it('leaves the kind unset for a session no harness opens', async () => {
    const f = fixture(scenarios[1]!, null);
    await f.ensure();
    const reserve = f.ctx.runMutation.mock.calls.find(
      ([ref]) =>
        functionRefName(ref).split(':')[1] === 'reserveSessionSlotAndInsert',
    );
    expect(reserve?.[1]).not.toHaveProperty('agentKind');
  });
});

describe('ensureAgentSession — where its agent runs [TASK-R91]', () => {
  const create = async (
    placement: 'any' | 'device' | 'server' | undefined,
    deviceLogin?: { harness: string; avoidDevices: readonly string[] },
  ) => {
    const f = fixture(scenarios[0]!, null);
    await ensureAgentSession(f.ctx, {
      organizationId: 'org_1',
      sessionId: 'session_1',
      owner: scenarios[0]!.owner,
      agentKind: 'claude-code',
      ...(placement !== undefined ? { placement } : {}),
      ...(deviceLogin !== undefined ? { deviceLogin } : {}),
    });
    return runtime.sessionCreate.mock.calls.at(-1)?.[0];
  };

  it('asks for a device or the server for an agent that runs anywhere', async () => {
    expect(await create(undefined)).toMatchObject({
      placement: 'device',
      requires: { harness: 'claude-code' },
    });
    expect(await create('any')).not.toHaveProperty('requires.device');
  });

  it('asks for a device only for a device-only agent', async () => {
    expect(await create('device')).toMatchObject({
      placement: 'device',
      requires: { harness: 'claude-code', device: true },
    });
    // A device sign-in already keeps it on a device.
    const onLogin = await create('device', {
      harness: 'claude-code',
      avoidDevices: [],
    });
    expect(onLogin).toMatchObject({ requires: { login: 'claude-code' } });
    expect(onLogin).not.toHaveProperty('requires.device');
  });

  it('keeps an agent kept on the server on the server', async () => {
    expect(await create('server')).toMatchObject({ placement: 'server' });
  });
});
