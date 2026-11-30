'use node';

import { installedHarness } from '../../../../lib/harnesses/types';
import type { ActionCtx } from '../../lib/ctx';
import { internal } from '../../lib/handler_names';
import {
  projectAgentOwnerId,
  workflowExecutionOwnerId,
} from '../../sandbox/session_naming';
import {
  SessionDuplicateError,
  SessionNotFoundError,
  SpawnerBusyError,
  sessionAcquire,
  sessionCreate,
  sessionStopIfIdle,
} from './helpers/session_client';

type SessionContext = Pick<ActionCtx, 'runQuery' | 'runMutation'>;

/** Project agents retain their workspace across tasks — the standing one,
 * and one per member who starts their runs; a workflow's agent and script
 * nodes share one workspace for that execution. Admission and recovery are
 * identical, but quota release must keep the owner's policy. */
export type AgentSessionOwner =
  | { type: 'project_agent'; agentId: string }
  | { type: 'workflow_run'; runId: string };

function ownerPolicy(
  ctx: SessionContext,
  organizationId: string,
  owner: AgentSessionOwner,
) {
  if (owner.type === 'project_agent') {
    return {
      ownerType: owner.type,
      ownerId: projectAgentOwnerId(owner.agentId),
      createdBy: 'system:task-agent',
      releaseSlot: () =>
        ctx.runMutation(
          internal.sandbox.session_mutations.releaseProjectAgentSessionSlot,
          { organizationId, agentId: owner.agentId },
        ),
    };
  }
  return {
    ownerType: owner.type,
    ownerId: workflowExecutionOwnerId(owner.runId),
    createdBy: 'system:automation',
    releaseSlot: () =>
      ctx.runMutation(
        internal.sandbox.session_mutations.hibernateAutomationScopedSession,
        { executionId: owner.runId },
      ),
  };
}

/**
 * Ensure an agent-profile session only AFTER reserving its organization slot.
 * A duplicate create adopts the existing runtime without deleting workspace
 * data. Recreating compute under an existing row preserves its incarnation:
 * /agent, including the harness conversation store, survives a stop on both
 * backends. A new row returns no previous stamp, even when adopting an orphan,
 * so a caller cannot resume a conversation from an unproven incarnation.
 * A new row whose create fails first asks the spawner to stop whatever it
 * holds under the id unless a sibling turn is executing in it — compute
 * only: the workspace stays, since the id may name one preserved for the
 * owner's next turn — then reads `failed`; the sandbox watchdog collects
 * what that best-effort stop could not.
 */
export async function ensureAgentSession(
  ctx: SessionContext,
  args: {
    organizationId: string;
    sessionId: string;
    owner: AgentSessionOwner;
    /** The harness the session runs (`claude-code`, `codex`, …) — the
     * row's `agent_kind`, which names the session in the harness-turn
     * metrics; absent for a session no harness turn opens. */
    agentKind?: string;
    /** The turn runs on a device's own sign-in (TASK-R87): a session made
     * now goes only to a connected device holding one, never the server, and
     * to none of `avoidDevices`, whose sign-in is at its usage limit. */
    deviceLogin?: { harness: string; avoidDevices: readonly string[] };
    /** Where a session made now may start (TASK-R91): `any` (absent) on a
     * connected device with room, else the server; `device` on such a
     * device only, never the server; `server` on the server only. */
    placement?: 'any' | 'device' | 'server';
  },
): Promise<{ liveCreatedAt: number | undefined }> {
  const { organizationId, sessionId } = args;
  const policy = ownerPolicy(ctx, organizationId, args.owner);
  // A project agent owns more than one workspace — its standing one and one
  // per member who starts its runs — so its row is found by session id too.
  const existing: {
    status: string;
    createdAt: number;
    profile?: unknown;
  } | null = await ctx.runQuery(
    internal.sandbox.session_queries.getActiveSessionByOwner,
    {
      ownerType: policy.ownerType,
      ownerId: policy.ownerId,
      ...(args.owner.type === 'project_agent' ? { sessionId } : {}),
    },
  );

  if (existing !== null) {
    // Re-read and re-admit even when the query saw an active row: a previous
    // turn may have released it since. This happens before acquiring warm
    // compute, staging files or provisioning keys.
    const admitted = await ctx.runMutation(
      internal.sandbox.session_mutations.resumeSessionSlotWithCapCheck,
      { organizationId, sessionId },
    );
    if (admitted === false)
      throw new Error(`Sandbox allocation for ${sessionId} no longer exists`);
    try {
      if (!(await sessionAcquire(sessionId))) {
        await createOrAcquireSession(
          sessionId,
          organizationId,
          existing.profile === 'agent-light' ? 'agent-light' : 'agent',
          args.owner.type,
          args.agentKind,
          args.deviceLogin,
          args.placement,
        );
      }
    } catch (error) {
      await policy.releaseSlot().catch((releaseError: unknown) => {
        console.warn(
          '[sandbox.session] slot release after failed resume failed:',
          releaseError,
        );
      });
      throw error;
    }
    return { liveCreatedAt: existing.createdAt };
  }

  const profile =
    process.env.SANDBOX_AGENT_PROFILE === 'agent-light'
      ? 'agent-light'
      : 'agent';
  const rowId: string = await ctx.runMutation(
    internal.sandbox.session_mutations.reserveSessionSlotAndInsert,
    {
      organizationId,
      sessionId,
      profile,
      ownerType: policy.ownerType,
      ownerId: policy.ownerId,
      createdBy: policy.createdBy,
      ...(args.agentKind !== undefined ? { agentKind: args.agentKind } : {}),
    },
  );
  try {
    await createOrAcquireSession(
      sessionId,
      organizationId,
      profile,
      args.owner.type,
      args.agentKind,
      args.deviceLogin,
      args.placement,
    );
  } catch (error) {
    // The spawner may already hold what this create made (one cut short
    // between Docker's create and start stays `created`), and a `failed` row
    // is never reconciled, resumed or listed. Stop it while this row still
    // holds the owner's slot: once it reads `failed`, a fresh create of the
    // same deterministic id may start, and a later stop would hit that one.
    // Only an idle session's compute goes: a sibling turn of the same owner
    // can resume this still-`creating` row and create or adopt the session
    // itself, and its running exec must never die for this turn's failure. A
    // container that never started runs no exec, so it is idle. The workspace
    // always stays: this row is new because the last one was settled, not
    // because nothing is kept under the id — a container lost to a host
    // reboot or the OOM killer leaves its workspace for the next turn, and a
    // create that then fails (runnerd slow to start, an unreachable spawner)
    // must not turn that loss into the loss of the files. Deleting what
    // nothing owns is the workspace cleanup's. A spawner that refused the
    // create for want of room (429) made nothing to stop, and its row is
    // settled as collected: the watchdog's COLLECT pass would otherwise run
    // that very stop once the row's grace had passed.
    if (error instanceof SpawnerBusyError) {
      await ctx.runMutation(
        internal.sandbox.session_mutations.setSessionStatus,
        { rowId, status: 'failed', collected: true },
      );
      throw error;
    }
    await sessionStopIfIdle(sessionId)
      .then(({ busy }) => {
        if (busy)
          console.warn(
            `[sandbox.session] ${sessionId} runs a sibling turn's exec after this failed create; the watchdog collects it once idle`,
          );
      })
      .catch((stopError: unknown) => {
        console.warn(
          `[sandbox.session] stop after failed create of ${sessionId} failed (the watchdog collects it):`,
          stopError,
        );
      });
    await ctx.runMutation(internal.sandbox.session_mutations.setSessionStatus, {
      rowId,
      status: 'failed',
    });
    throw error;
  }
  await ctx.runMutation(internal.sandbox.session_mutations.setSessionStatus, {
    rowId,
    status: 'active',
  });
  return { liveCreatedAt: undefined };
}

async function createOrAcquireSession(
  sessionId: string,
  organizationId: string,
  profile: 'agent' | 'agent-light',
  ownerType: AgentSessionOwner['type'],
  harness: string | undefined,
  deviceLogin?: { harness: string; avoidDevices: readonly string[] },
  placement: 'any' | 'device' | 'server' = 'any',
): Promise<void> {
  // A project agent kept on the server never starts on a device; one kept
  // on devices never on the server (TASK-R91).
  const onDevice = placement === 'device' && deviceLogin === undefined;
  try {
    // Agent and automation workspaces may start on one of the organization's
    // connected devices; once started, a workspace keeps its machine. A raw
    // device takes only a session whose harness it has installed.
    await sessionCreate({
      sessionId,
      organizationId,
      profile,
      workload: ownerType === 'project_agent' ? 'project' : 'workflow',
      placement: placement === 'server' ? 'server' : 'device',
      ...(harness === undefined && deviceLogin === undefined && !onDevice
        ? {}
        : {
            requires: {
              ...(harness === undefined
                ? {}
                : { harness: installedHarness(harness) }),
              ...(deviceLogin === undefined
                ? {}
                : {
                    login: installedHarness(deviceLogin.harness),
                    avoidDevices: [...deviceLogin.avoidDevices],
                  }),
              ...(onDevice ? { device: true } : {}),
            },
          }),
    });
  } catch (error) {
    if (!(error instanceof SessionDuplicateError)) throw error;
    // An orphan or concurrent create may already be released. Adopting its
    // existence alone would leave the new turn eligible for an idle stop.
    if (!(await sessionAcquire(sessionId)))
      throw new SessionNotFoundError(sessionId);
    console.warn(
      `[sandbox.session] adopting existing runtime for ${sessionId}`,
    );
  }
}

/**
 * What a turn on a device's own sign-in (TASK-R87) asks of the session it
 * starts: a connected device holding the sign-in, and none of the devices
 * whose sign-in is at its usage limit.
 */
export async function deviceLoginRequirement(
  ctx: SessionContext,
  args: { organizationId: string; providerSlug: string; harness: string },
): Promise<{ deviceLogin: { harness: string; avoidDevices: string[] } }> {
  const avoidDevices: string[] = await ctx.runQuery(
    internal.tasks.agent_runs.heldDeviceLogins,
    { organizationId: args.organizationId, providerSlug: args.providerSlug },
  );
  return { deviceLogin: { harness: args.harness, avoidDevices } };
}
