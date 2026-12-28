// @vitest-environment node

import { DEFAULT_SANDBOX_WORKSPACES } from '@tale/shared/schemas/governance';
import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ readGovernancePolicyForOrg: vi.fn() }));

vi.mock('../../lib/org-config.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/org-config.ts')>()),
  readGovernancePolicyForOrg: h.readGovernancePolicyForOrg,
}));

import { SandboxDeviceOfflineError } from '../../core/node_only/sandbox/helpers/session_client.ts';
import { RetryLaterError } from '../../jobs/retry-later.ts';
import {
  leftoverVerdict,
  retireOrganizationSandboxes,
  runWorkspaceCleanup,
  unusedWorkspaceDeletions,
  workspaceVerdict,
  type LeftoverOwner,
  type WorkspaceFacts,
  type WorkspaceSpawner,
} from './workspace-cleanup.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function facts(overrides: Partial<WorkspaceFacts>): WorkspaceFacts {
  return {
    ownerType: 'project_agent',
    ownerId: 'agent-1',
    inUse: false,
    pinned: false,
    runQueued: false,
    agentExists: true,
    memberLeft: false,
    runStatus: null,
    runEndedAt: null,
    lastUsedAt: NOW - DAY,
    ...overrides,
  };
}

// A rule in force for a long time: only the workspace's own use counts.
const context = {
  now: NOW,
  policy: DEFAULT_SANDBOX_WORKSPACES,
  unusedRuleSince: NOW - 400 * DAY,
};

describe('workspaceVerdict', () => {
  it("deletes a deleted agent's workspace even while pinned or warm [SBX-R13]", () => {
    for (const extra of [{}, { pinned: true }, { inUse: true }]) {
      expect(
        workspaceVerdict(facts({ agentExists: false, ...extra }), context),
      ).toEqual({ retire: true, reason: 'agent_deleted', mode: 'idle' });
    }
  });

  it('deletes the workspace of a member who left even while pinned or warm [SBX-R13]', () => {
    for (const extra of [{}, { pinned: true }, { inUse: true }]) {
      expect(
        workspaceVerdict(facts({ memberLeft: true, ...extra }), context),
      ).toEqual({ retire: true, reason: 'member_removed', mode: 'idle' });
    }
  });

  it("keeps a live agent's workspace in use, pinned or about to be used [SBX-R10] [SBX-R12]", () => {
    const old = NOW - 400 * DAY;
    for (const extra of [
      { inUse: true },
      { pinned: true },
      { runQueued: true },
    ]) {
      expect(
        workspaceVerdict(facts({ lastUsedAt: old, ...extra }), context),
      ).toEqual({ retire: false });
    }
  });

  it("deletes a live agent's workspace once unused past the window [SBX-R12]", () => {
    expect(
      workspaceVerdict(facts({ lastUsedAt: NOW - 31 * DAY }), context),
    ).toEqual({ retire: true, reason: 'unused', mode: 'stopped' });
    expect(
      workspaceVerdict(facts({ lastUsedAt: NOW - 29 * DAY }), context),
    ).toEqual({ retire: false });
  });

  it('follows the organization policy: its window, or no deletion at all [SBX-R12]', () => {
    const lastUsedAt = NOW - 8 * DAY;
    expect(
      workspaceVerdict(facts({ lastUsedAt }), {
        ...context,
        policy: { ...DEFAULT_SANDBOX_WORKSPACES, unusedDays: 7 },
      }),
    ).toEqual({ retire: true, reason: 'unused', mode: 'stopped' });
    expect(
      workspaceVerdict(facts({ lastUsedAt: NOW - 4000 * DAY }), {
        ...context,
        policy: {
          ...DEFAULT_SANDBOX_WORKSPACES,
          deleteUnused: false,
          unusedDays: 7,
        },
      }),
    ).toEqual({ retire: false });
  });

  it('waits a full window after the rule took effect before deleting for disuse [SBX-R12] [SBX-R13]', () => {
    // An upgrade, a rule turned on or a shortened window 29 days ago: a
    // workspace unused for a year still has a day left.
    const justApplied = { ...context, unusedRuleSince: NOW - 29 * DAY };
    expect(
      workspaceVerdict(facts({ lastUsedAt: NOW - 365 * DAY }), justApplied),
    ).toEqual({ retire: false });
    expect(
      workspaceVerdict(facts({ lastUsedAt: NOW - 365 * DAY }), {
        ...justApplied,
        unusedRuleSince: NOW - 31 * DAY,
      }),
    ).toEqual({ retire: true, reason: 'unused', mode: 'stopped' });
    // An owner's deletion never waits for it.
    expect(
      workspaceVerdict(facts({ agentExists: false }), justApplied),
    ).toEqual({ retire: true, reason: 'agent_deleted', mode: 'idle' });
  });

  it("keeps an automation run's workspace until the run ended an hour ago", () => {
    const run = (status: string | null, endedAgoMs: number) =>
      workspaceVerdict(
        facts({
          ownerType: 'workflow_run',
          ownerId: 'run-1:@workflow',
          runStatus: status,
          runEndedAt: status === null ? null : NOW - endedAgoMs,
        }),
        context,
      );
    expect(run('running', 3 * DAY)).toEqual({ retire: false });
    expect(run('success', 10 * 60_000)).toEqual({ retire: false });
    expect(run('failed', 2 * 60 * 60_000)).toEqual({
      retire: true,
      reason: 'orphaned',
      mode: 'stopped',
    });
    // The run's own rows went with the retention purge.
    expect(run(null, 0)).toEqual({
      retire: true,
      reason: 'orphaned',
      mode: 'stopped',
    });
  });

  it('treats a render or unknown owner as orphaned unless it is in use', () => {
    for (const ownerType of ['render', 'thread']) {
      expect(workspaceVerdict(facts({ ownerType }), context)).toEqual({
        retire: true,
        reason: 'orphaned',
        mode: 'stopped',
      });
      expect(
        workspaceVerdict(facts({ ownerType, inUse: true }), context),
      ).toEqual({ retire: false });
    }
  });
});

/**
 * The day a stopped workspace will be deleted, as the workspace list shows
 * it, from the policy the sweep reads: the organization's own, or the
 * defaults when it never set one.
 */
describe('unusedWorkspaceDeletions', () => {
  /** One stopped project-agent workspace, last used ten days ago, under a
   * rule in force for a long time. */
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- answers each read by the table it names
  const sql = (async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('FROM app.sandbox_workspace_retention')) {
      return [{ days: 30, since: NOW - 400 * DAY }];
    }
    if (text.includes('WITH incarnations AS')) {
      return [facts({ lastUsedAt: NOW - 10 * DAY })];
    }
    return [];
  }) as unknown as Sql;

  const deletions = () => unusedWorkspaceDeletions(sql, 'org-1', ['pa-1'], NOW);

  it('deletes after 30 days, switched on, unless the organization set otherwise [SBX-R12]', async () => {
    // No policy of its own: the defaults decide.
    h.readGovernancePolicyForOrg.mockResolvedValueOnce(null);
    expect(await deletions()).toEqual(new Map([['pa-1', NOW + 20 * DAY]]));

    h.readGovernancePolicyForOrg.mockResolvedValueOnce({
      ...DEFAULT_SANDBOX_WORKSPACES,
      unusedDays: 60,
    });
    expect(await deletions()).toEqual(new Map([['pa-1', NOW + 50 * DAY]]));

    h.readGovernancePolicyForOrg.mockResolvedValueOnce({
      ...DEFAULT_SANDBOX_WORKSPACES,
      deleteUnused: false,
    });
    expect(await deletions()).toEqual(new Map());
  });
});

describe('leftoverVerdict', () => {
  const leftover = (
    sessionId: string,
    owner: LeftoverOwner,
    agentExists = false,
  ) => leftoverVerdict({ sessionId, owner, agentExists });

  it("deletes a workspace no row names only when it is this deployment's", () => {
    for (const sessionId of ['pa-agent-1', 'wf-run-1-abc']) {
      expect(leftover(sessionId, 'ours')).toBe(true);
      expect(leftover(sessionId, 'deleted')).toBe(true);
      // Another deployment's on a shared spawner or namespace, or one the
      // spawner cannot attribute: never guessed at.
      expect(leftover(sessionId, 'foreign')).toBe(false);
      expect(leftover(sessionId, 'unknown')).toBe(false);
    }
  });

  it("keeps a project agent's workspace while its agent exists", () => {
    expect(leftover('pa-agent-1', 'ours', true)).toBe(false);
  });

  it("deletes a crawler render's wherever it ran", () => {
    for (const owner of ['ours', 'deleted', 'foreign', 'unknown'] as const) {
      expect(leftover('rnd-0123456789abcdef', owner)).toBe(true);
    }
  });
});

function scriptedSpawner(script: {
  offline?: ReadonlySet<string>;
  failKeys?: ReadonlySet<string>;
  /** The gateway cannot remove the organization's provider keys yet. */
  gatewayDown?: { value: boolean };
  /** How far each workspace's deletion has come, as the spawner answers —
   * `done` unless scripted; `legacy` is a spawner older than the contract,
   * whose answer carries no deletion state at all. */
  deletion?: ReadonlyMap<
    string,
    'done' | 'pending' | 'failed' | 'handed_off' | 'legacy'
  >;
}) {
  const calls: string[] = [];
  const spawner: WorkspaceSpawner = {
    destroy: async (sessionId, mode) => {
      calls.push(`destroy ${sessionId} ${mode}`);
      if (script.offline?.has(sessionId)) {
        throw new SandboxDeviceOfflineError('device-1');
      }
      const deletion = script.deletion?.get(sessionId) ?? 'done';
      return {
        destroyed: true,
        busy: false,
        ...(deletion === 'legacy' ? {} : { deletion }),
      };
    },
    inventory: async () => null,
    usage: async () => null,
    teardownOrganization: async (organizationId) => {
      calls.push(`teardown ${organizationId}`);
      return {};
    },
    disconnectDevice: async (deviceId) => {
      calls.push(`disconnect ${deviceId}`);
      return {};
    },
    revokeKey: async (keyId) => {
      calls.push(`revoke ${keyId}`);
      if (script.failKeys?.has(keyId)) throw new Error('gateway down');
    },
    removeOrganizationFromGateway: async (organizationId) => {
      calls.push(`gateway ${organizationId}`);
      if (script.gatewayDown?.value) throw new Error('gateway down');
      return { records: 1, keys: 2 };
    },
    unpin: async (sessionId) => {
      calls.push(`unpin ${sessionId}`);
    },
  };
  return { spawner, calls };
}

describe('retireOrganizationSandboxes', () => {
  const payload = {
    organizationId: 'org-gone',
    sessionIds: ['pa-1', 'wf-2'],
    gatewayKeyIds: ['key-1'],
    deviceIds: ['device-1'],
    teardown: true,
  };

  const alone = { otherSlicesPending: async () => 0 };

  it('asks for a retry while it only waits, and fails outright when the gateway does', async () => {
    const waiting = scriptedSpawner({ offline: new Set(['pa-1']) });
    await expect(
      retireOrganizationSandboxes(payload, {
        ...alone,
        spawner: waiting.spawner,
      }),
    ).rejects.toBeInstanceOf(RetryLaterError);

    const broken = scriptedSpawner({ gatewayDown: { value: true } });
    await expect(
      retireOrganizationSandboxes(payload, {
        ...alone,
        spawner: broken.spawner,
      }),
    ).rejects.not.toBeInstanceOf(RetryLaterError);
  });

  it('destroys every workspace whatever runs in it, then tears the organization down [SBX-R13]', async () => {
    const { spawner, calls } = scriptedSpawner({});
    await retireOrganizationSandboxes(payload, { ...alone, spawner });
    expect(calls).toEqual([
      'revoke key-1',
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
      'disconnect device-1',
      'teardown org-gone',
    ]);
  });

  it('removes the provider keys it gave the gateway even while a device is out of reach [SBX-R13]', async () => {
    const { spawner, calls } = scriptedSpawner({ offline: new Set(['pa-1']) });
    await expect(
      retireOrganizationSandboxes(payload, { ...alone, spawner }),
    ).rejects.toThrow(/pa-1 \(offline\)/);
    // Its credentials leave the gateway at once; only the devices and the
    // spawner's teardown wait for the device.
    expect(calls).toEqual([
      'revoke key-1',
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);
  });

  it('throws for a retry while the gateway still holds its provider keys [SBX-R13]', async () => {
    const gatewayDown = { value: true };
    const { spawner, calls } = scriptedSpawner({ gatewayDown });
    await expect(
      retireOrganizationSandboxes(payload, { ...alone, spawner }),
    ).rejects.toThrow(/incomplete: gateway provider keys$/);
    expect(calls).toEqual([
      'revoke key-1',
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);

    // The queue's retry, once the gateway answers.
    gatewayDown.value = false;
    calls.length = 0;
    await retireOrganizationSandboxes(payload, { ...alone, spawner });
    expect(calls).toEqual([
      'revoke key-1',
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
      'disconnect device-1',
      'teardown org-gone',
    ]);
  });

  it('keeps its devices while a workspace on one is out of reach, and throws for a retry', async () => {
    const { spawner, calls } = scriptedSpawner({
      offline: new Set(['pa-1']),
      failKeys: new Set(['key-1']),
    });
    await expect(
      retireOrganizationSandboxes(payload, { ...alone, spawner }),
    ).rejects.toThrow(/key key-1.*pa-1 \(offline\)/);
    // The hub still knows where pa-1 lives: letting go of the device now
    // would strand its workspace on the machine.
    expect(calls).toEqual([
      'revoke key-1',
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);
  });

  it('leaves the gateway, the devices and the teardown to the last slice of a split organization', async () => {
    const { spawner, calls } = scriptedSpawner({});
    await retireOrganizationSandboxes(
      { ...payload, gatewayKeyIds: [], deviceIds: [], teardown: false },
      { ...alone, spawner },
    );
    expect(calls).toEqual(['destroy pa-1 force', 'destroy wf-2 force']);
  });

  it('is not done while a workspace is out of use but its bytes are still on disk [SBX-R13]', async () => {
    const deletion = new Map<
      string,
      'done' | 'pending' | 'failed' | 'handed_off' | 'legacy'
    >([
      ['pa-1', 'pending'],
      ['wf-2', 'failed'],
    ]);
    const { spawner, calls } = scriptedSpawner({ deletion });
    const last = { ...payload, gatewayKeyIds: [] };
    await expect(
      retireOrganizationSandboxes(last, { ...alone, spawner }),
    ).rejects.toThrow(/pa-1 \(deleting\), wf-2 \(deletion_failed\)/);
    // The devices and the spawner's teardown wait for those bytes too.
    expect(calls).toEqual([
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);

    // The queue's retry, once the spawner has deleted them.
    deletion.set('pa-1', 'done');
    deletion.set('wf-2', 'done');
    calls.length = 0;
    await retireOrganizationSandboxes(last, { ...alone, spawner });
    expect(calls).toEqual([
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
      'disconnect device-1',
      'teardown org-gone',
    ]);
  });

  it("settles only on an explicit completion — Docker's done or Kubernetes' hand-off — never on an older spawner's answer without one", async () => {
    // pa-1: 19776cf18's answer, given once the workspace was renamed into
    // the trash while its bytes were deleted in the background — or not.
    // wf-2: Kubernetes, whose PVC delete hands the volume to its
    // provisioner: its own contract, stated as such.
    const deletion = new Map<
      string,
      'done' | 'pending' | 'failed' | 'handed_off' | 'legacy'
    >([
      ['pa-1', 'legacy'],
      ['wf-2', 'handed_off'],
    ]);
    const { spawner, calls } = scriptedSpawner({ deletion });
    const last = { ...payload, gatewayKeyIds: [] };
    const refused = await retireOrganizationSandboxes(last, {
      ...alone,
      spawner,
    }).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'threw'),
    );
    expect(refused).toMatch(/: pa-1 \(deletion_unconfirmed\)$/);
    // Its devices stay connected: one may hold those bytes.
    expect(calls).toEqual([
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);

    // The spawner is updated, and answers how far the deletion came.
    deletion.set('pa-1', 'done');
    calls.length = 0;
    await retireOrganizationSandboxes(last, { ...alone, spawner });
    expect(calls).toContain('teardown org-gone');
  });

  it('lets go of the devices only once every other slice has finished', async () => {
    // A device's workspaces are reachable only while the hub knows it: a
    // slice still destroying some must not lose it under them.
    const { spawner, calls } = scriptedSpawner({});
    let pending = 2;
    const last = { ...payload, gatewayKeyIds: [] };
    const deps = { spawner, otherSlicesPending: async () => pending };
    await expect(retireOrganizationSandboxes(last, deps)).rejects.toThrow(
      /2 other slice\(s\) still running/,
    );
    expect(calls).toEqual([
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
    ]);
    pending = 0;
    calls.length = 0;
    await retireOrganizationSandboxes(last, deps);
    expect(calls).toEqual([
      'gateway org-gone',
      'destroy pa-1 force',
      'destroy wf-2 force',
      'disconnect device-1',
      'teardown org-gone',
    ]);
  });
});

describe('runWorkspaceCleanup — a spawner inventory it cannot read', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A sweep with no workspace of its own to judge, so it goes straight to
   * the inventory. */
  async function sweepWithInventory(inventory: () => Promise<null>) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every query of the owned pass answers no rows
    const sql = (async () => []) as unknown as Sql;
    const { spawner } = scriptedSpawner({});
    const result = await runWorkspaceCleanup(sql, {
      spawner: { ...spawner, inventory },
    });
    return { result, warn };
  }

  it('logs the sentence of a plain error, not its stack, and waits for the next sweep', async () => {
    // A deployment with no sandbox has no spawner token.
    const { result, warn } = await sweepWithInventory(async () => {
      throw new Error('SANDBOX_TOKEN is not set — the spawner signs requests');
    });

    expect(result.inventory).toBe('unavailable');
    expect(warn).toHaveBeenCalledWith(
      '[sandbox.cleanup] the spawner inventory is unavailable; owner-less workspaces wait for the next sweep:',
      'SANDBOX_TOKEN is not set — the spawner signs requests',
    );
  });

  it('keeps the stack of an error the runtime raised', async () => {
    const failure = new TypeError('fetch failed');
    const { warn } = await sweepWithInventory(async () => {
      throw failure;
    });

    expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
  });
});
