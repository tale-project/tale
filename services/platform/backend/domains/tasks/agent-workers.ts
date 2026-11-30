import { randomUUID } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import { installedHarness } from '../../../lib/harnesses/types';
import {
  isAgentRunWaitingReason,
  type AgentRunWaitingReason,
} from '../../../lib/shared/agent-run-waiting.ts';
import {
  renewSessionPlace,
  ROOM_PLACE_RENEW_MS,
  sandboxDevices,
} from '../../core/node_only/sandbox/helpers/session_client.ts';
import {
  SANDBOX_SESSION_LIVE_STATUSES,
  TASK_AGENT_OP_KIND,
} from '../../core/sandbox/session_constants.ts';
import {
  projectAgentWorker,
  workerFamilyBase,
  workerSessionId,
} from '../../core/sandbox/session_naming.ts';
import { isUniqueViolation } from '../../db/sql.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { lockOrgAdmission } from '../sandbox/admission-lock.ts';
import { sessionDestroyStates } from '../sandbox/destroy-schedule.ts';
import { projectSessionRoom } from '../sandbox/sessions.ts';
import { emitTaskRunHint, TASK_AGENT_RUN_DEADLINE_MS } from './agent-runs.ts';
import {
  admitModelCapacityInTx,
  readModelCapacityHold,
} from './model-capacity-holds.ts';
import { sessionIdForAgentRun } from './run-authority.ts';
import { readUsageLimitHolds } from './usage-limit-holds.ts';

/**
 * Agent workers: every run of a project agent that works at the same time
 * as another works in a sandbox of its own. A worker is one of the agent's
 * workspaces — worker 1 is the family's own id (`pa-<agent>`, or one
 * member's `pa-<agent>-m<hash>`), worker n >= 2 appends `-w<n>`
 * (`core/sandbox/session_naming.ts`). The kick writes the family's first
 * worker as the run's provisional session; the run's turn job CLAIMS a
 * worker right before it starts ({@link claimAgentWorker}), so a run that
 * waited takes whichever worker frees first. Each worker is one slot of the
 * organization's agent-worker budget (`maxSessionsPerOrg`), which a run
 * that finds none free waits for, parked with its reason.
 */

/** How long a worker whose run failed or was cancelled after launch is kept
 * for that run's task, so its retry (or a person's Retry) finds the
 * conversation and the unpublished files it left there. Other runs take it
 * only when nothing else is free. */
const WORKER_TASK_HOLD_MS = 15 * 60 * 1000;

/** A run's working time can reach at most this long after its kick, however
 * long it waited for a worker (`agentRunWorkDeadline`). */
const AGENT_RUN_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * A run a wake restarted from its park and that has not claimed a worker
 * yet, as SQL over `app.project_agent_runs`: queued, not parked, without a
 * claim, and still carrying the reason it waited for. A park writes the
 * reason, a wake keeps it and the claim clears it, so between its wake and
 * its claim the reason also marks the run's place in line
 * ({@link workerRoom}). A run parked without a reason keeps no place.
 */
const WOKEN_RUN_SQL = `(status = 'queued'
  AND waiting_for_capacity_at_ms IS NULL
  AND session_claimed_at_ms IS NULL
  AND waiting_reason IS NOT NULL)`;

/** One worker of the run's family that has a live session row. */
export interface FamilyWorker {
  sessionId: string;
  worker: number;
  /** Starting in it takes no new slot: it is creating, active or degraded,
   * or pinned (a resume of those never re-counts the budget). */
  warm: boolean;
  /** An administrator's Destroy of it is queued or running. */
  destroyPending: boolean;
}

/** What a worker claim decides on. */
export interface WorkerFacts {
  agentId: string;
  taskId: string;
  /** The family's first worker: the agent's standing id, or one member's. */
  base: string;
  /** The worker this run already holds a claim on (a recovered start). */
  claimed?: string;
  /** Workers another run works in or has claimed, or a process of an ended
   * run of another task still runs in. */
  occupied: ReadonlySet<string>;
  /** The family's workers that have a live session row. */
  workers: readonly FamilyWorker[];
  /** The worker of the task's latest launched run of this agent. */
  previous?: string;
  /** Workers kept for another task (`WORKER_TASK_HOLD_MS`), by session id. */
  heldFor: ReadonlyMap<string, string>;
  /** Agent-worker slots the organization has left for this run. */
  room: number;
  /** Workers whose sandbox host refused this run while it waited for room
   * (`host_refused_session_ids`, `TASK-R85`). */
  refused?: ReadonlySet<string>;
  /** Where a connected device of the organization has room now, as its
   * sandbox hub reports: whether it would take a new worker, and the workers
   * placed on such a device. Read only for a run a host refused. */
  devices?: { room: boolean; workers: ReadonlySet<string> };
  /** The run works on a device's own sign-in (`device-login`, TASK-R87):
   * only a worker on a connected device that holds the sign-in, runs the
   * run's harness and is not at its usage limit can take it. */
  deviceLogin?: DeviceLoginRoom;
  /** The agent runs on devices only (`placement: device`, TASK-R91): only a
   * worker on a connected device that runs the run's harness can take it,
   * and a new one only while such a device has room. Its `heldUntilMs` is
   * null and `held` empty: no sign-in of its own is waited for. */
  deviceOnly?: DeviceLoginRoom;
  /** The agent runs on the server only (`placement: server`, TASK-R91):
   * the workers placed on a connected device, which no run of it takes. */
  serverOnly?: ReadonlySet<string>;
}

/** Where a run on a device's own sign-in can start now (TASK-R87). */
export interface DeviceLoginRoom {
  /** Workers placed on a device that holds the sign-in, runs the run's
   * harness and whose sign-in is not held. */
  workers: ReadonlySet<string>;
  /** Such a device has a free slot for a new worker. */
  room: boolean;
  /** When the earliest held sign-in of a device that would otherwise take
   * the run resets, epoch ms; null when none is held. */
  heldUntilMs: number | null;
  /** The devices whose sign-in is at its limit: the hub passes over them. */
  held: readonly string[];
}

export type WorkerChoice =
  | { sessionId: string; worker: number }
  | {
      wait: Extract<
        AgentRunWaitingReason,
        | 'org_limit'
        | 'destroy_pending'
        | 'usage_limit'
        | 'device_login'
        | 'device'
      >;
    };

/**
 * Which worker a run starts in. Pure: the claim reads the facts under the
 * agent's lock. A worker is free when no other run works in it or has
 * claimed it; one that takes no new slot is warm. In order:
 *
 * 0. the worker the run already claimed, when it is still free;
 * 1. the task's previous worker, which keeps its conversation and files;
 * 2. a warm free worker, lowest number first;
 * 3. a stopped free worker, lowest number first, while a slot is left —
 *    reuse before create keeps the workspaces on disk few;
 * 4. none of those, but a free worker an administrator is destroying: the
 *    run waits for the Destroy rather than opening a worker beside it;
 * 5. a new worker, the lowest number that names no live workspace, while a
 *    slot is left;
 * 6. a warm worker kept for another task's retry, as the last resort.
 *
 * Otherwise the run waits for a slot (`org_limit`). A worker kept for
 * another task is skipped by 2 and 3.
 *
 * A run a sandbox host refused (`refused`) first takes, in the same order,
 * only a worker it can start in without asking that host again
 * (`TASK-R85`): the previous worker or a warm free one when it was not
 * refused or is placed on a connected device with room now (`devices`); a
 * stopped free one placed on such a device, while a slot is left; or, while
 * a slot is left and a device has room, the new worker 5 names, which the
 * sandbox hub places there. Only when none fits does it choose as above,
 * and waits for room in its previous worker as it always did. The worker it
 * already claimed comes first either way.
 */
export function chooseWorker(input: WorkerFacts): WorkerChoice {
  // A worker placed where the agent may no longer run is taken by none of
  // its runs: busy for this choice, so a new one opens on the server
  // instead (TASK-R91).
  const facts: WorkerFacts =
    input.serverOnly === undefined || input.serverOnly.size === 0
      ? input
      : {
          ...input,
          occupied: new Set([...input.occupied, ...input.serverOnly]),
        };
  const byNumber = [...facts.workers].sort((a, b) => a.worker - b.worker);
  const known = new Map(byNumber.map((w) => [w.sessionId, w]));
  const free = byNumber.filter((w) => !facts.occupied.has(w.sessionId));
  const startable = (w: FamilyWorker) =>
    !w.destroyPending && (w.warm || facts.room > 0);
  const kept = (w: FamilyWorker) => {
    const task = facts.heldFor.get(w.sessionId);
    return task !== undefined && task !== facts.taskId;
  };
  const pick = (w: { sessionId: string; worker: number }) => ({
    sessionId: w.sessionId,
    worker: w.worker,
  });
  // The claimed or previous worker, when it is free and may start.
  const own = (sessionId: string | undefined, claimed: boolean) => {
    if (sessionId === undefined || facts.occupied.has(sessionId)) return null;
    const worker = known.get(sessionId);
    if (worker !== undefined) {
      return startable(worker) && (claimed || !kept(worker))
        ? pick(worker)
        : null;
    }
    // A worker with no live row (never created, or destroyed since) is
    // opened again under the same id, which takes a slot.
    const number = projectAgentWorker(facts.agentId, sessionId);
    return number?.base === facts.base && facts.room > 0
      ? { sessionId, worker: number.worker }
      : null;
  };
  // The lowest number that names no live workspace.
  const fresh = () => {
    for (let worker = 1; ; worker += 1) {
      const sessionId = workerSessionId(facts.agentId, facts.base, worker);
      if (!known.has(sessionId) && !facts.occupied.has(sessionId)) {
        return { sessionId, worker };
      }
    }
  };

  if (facts.deviceLogin !== undefined || facts.deviceOnly !== undefined) {
    return chooseDeviceLoginWorker(
      facts,
      facts.deviceLogin ?? facts.deviceOnly ?? NO_DEVICE_ROOM,
      { free, own, kept, pick, fresh },
      facts.deviceLogin !== undefined ? 'device_login' : 'device',
    );
  }
  const claimed = own(facts.claimed, true);
  if (claimed !== null) return claimed;
  const refused = facts.refused ?? new Set<string>();
  if (refused.size > 0) {
    const onDevice = (sessionId: string) =>
      facts.devices?.workers.has(sessionId) === true;
    const elsewhere = (sessionId: string) =>
      !refused.has(sessionId) || onDevice(sessionId);
    const previous =
      facts.previous !== undefined && elsewhere(facts.previous)
        ? own(facts.previous, false)
        : null;
    if (previous !== null) return previous;
    const warm = free.find(
      (w) => w.warm && !w.destroyPending && !kept(w) && elsewhere(w.sessionId),
    );
    if (warm !== undefined) return pick(warm);
    if (facts.room > 0) {
      const placed = free.find(
        (w) => !w.destroyPending && !kept(w) && onDevice(w.sessionId),
      );
      if (placed !== undefined) return pick(placed);
      // A new workspace goes to the device with the most room, whatever its
      // number: one a host refused before is not walked past.
      if (facts.devices?.room === true) return fresh();
    }
  }
  const previous = own(facts.previous, false);
  if (previous !== null) return previous;
  const warm = free.find((w) => w.warm && !w.destroyPending && !kept(w));
  if (warm !== undefined) return pick(warm);
  if (facts.room > 0) {
    const stopped = free.find((w) => !w.destroyPending && !kept(w));
    if (stopped !== undefined) return pick(stopped);
  }
  if (free.some((w) => w.destroyPending)) return { wait: 'destroy_pending' };
  if (facts.room > 0) return fresh();
  const lastResort = free.find((w) => w.warm && !w.destroyPending);
  if (lastResort !== undefined) return pick(lastResort);
  return { wait: 'org_limit' };
}

/**
 * The worker a run on a device's own sign-in starts in (TASK-R87): in the
 * order {@link chooseWorker} keeps — the claimed, the task's previous, a warm
 * free, a stopped free one — but only a worker on a device that can take the
 * run now ({@link DeviceLoginRoom}), and a new one only while such a device
 * has a free slot, which the sandbox hub then places it on. Otherwise it
 * waits: for a worker slot of the organization (`org_limit`), for the
 * earliest sign-in to reset when every device that holds one is at its limit
 * (`usage_limit`), or for a device with room (`device_login`).
 */
function chooseDeviceLoginWorker(
  facts: WorkerFacts,
  login: DeviceLoginRoom,
  helpers: {
    free: readonly FamilyWorker[];
    own: (
      sessionId: string | undefined,
      claimed: boolean,
    ) => { sessionId: string; worker: number } | null;
    kept: (w: FamilyWorker) => boolean;
    pick: (w: FamilyWorker) => { sessionId: string; worker: number };
    fresh: () => { sessionId: string; worker: number };
  },
  /** What a run waits for when no device can take it: a device's sign-in
   * (`device_login`), or a device at all for a device-only agent
   * (`device`). */
  noDevice: 'device_login' | 'device' = 'device_login',
): WorkerChoice {
  const allowed = (sessionId: string | undefined): boolean =>
    sessionId !== undefined && login.workers.has(sessionId);
  if (allowed(facts.claimed)) {
    const claimed = helpers.own(facts.claimed, true);
    if (claimed !== null) return claimed;
  }
  if (allowed(facts.previous)) {
    const previous = helpers.own(facts.previous, false);
    if (previous !== null) return previous;
  }
  const warm = helpers.free.find(
    (w) =>
      w.warm && !w.destroyPending && !helpers.kept(w) && allowed(w.sessionId),
  );
  if (warm !== undefined) return helpers.pick(warm);
  if (facts.room > 0) {
    const stopped = helpers.free.find(
      (w) => !w.destroyPending && !helpers.kept(w) && allowed(w.sessionId),
    );
    if (stopped !== undefined) return helpers.pick(stopped);
    if (login.room) return helpers.fresh();
  }
  if (facts.room <= 0 && (login.room || login.workers.size > 0)) {
    return { wait: 'org_limit' };
  }
  return {
    wait:
      login.heldUntilMs !== null && !login.room && login.workers.size === 0
        ? 'usage_limit'
        : noDevice,
  };
}

/** No connected device to start on. */
const NO_DEVICE_ROOM: DeviceLoginRoom = {
  workers: new Set(),
  room: false,
  heldUntilMs: null,
  held: [],
};

/** What a claim did: the run holds a worker now (`moved` when it left the
 * session it named before, which may leave that one idle), or it was parked
 * to wait for one. */
export type WorkerClaim =
  | { sessionId: string; worker: number; moved: boolean }
  | {
      parked: Extract<
        AgentRunWaitingReason,
        | 'org_limit'
        | 'destroy_pending'
        | 'model_capacity'
        | 'usage_limit'
        | 'device_login'
        | 'device'
      >;
    };

interface ClaimedRun {
  agentId: string;
  taskId: string;
  projectId: string;
  startedBy: string;
  sessionId: string;
  claimedAt: number | null;
  /** The model the run's serving names, and its provider: the key of a
   * model capacity hold (`model-capacity-holds.ts`). */
  model: string;
  modelProvider: string | null;
  /** A wake restarted the run from its park and it has not claimed since:
   * it keeps its place in line ({@link workerRoom}). */
  woken: boolean;
  /** The workers whose sandbox host refused the run ({@link
   * WorkerFacts.refused}). */
  hostRefused: string[];
}

/**
 * Claim the worker a queued run starts in — the `task.agent_turn` job's
 * step before its resume plan, so the kick, every wake, the retry and the
 * stranded-start recovery all choose through it. One transaction under the
 * agent's lock (every claim of one agent, both families, runs one at a time)
 * and the organization's admission lock (the budget it counts is the one
 * reserves and releases count), then the run's row:
 *
 * - the run's family is re-checked by its starter's rights now: a run whose
 *   starter lost the Editor role while it waited moves into the member's own
 *   family, never the other way round;
 * - a worker is chosen ({@link chooseWorker}), another than one whose
 *   sandbox host refused the run when it can be, and written into the run's
 *   `session_id` with the claim stamp; or
 * - the run is parked with its reason when no worker can take it — never a
 *   refusal: a wake restarts it when a worker or a slot frees.
 *
 * Null when the run is no longer queued under this exec, or is parked: the
 * job stands down. A second claimed live run on one worker is refused by the
 * schema (`project_agent_runs_one_per_worker`); the claim reads again on
 * that, three times at most.
 */
export async function claimAgentWorker(
  sql: Sql,
  args: { organizationId: string; runId: string; execId: string },
): Promise<WorkerClaim | null> {
  const room = await readDeviceRoom(sql, args);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await sql.begin((tx) => claimInTx(tx, args, room));
    } catch (error) {
      if (!isUniqueViolation(error) || attempt >= 3) throw error;
      console.warn(
        `[task-agent] worker claim for ${args.execId} met a held worker — reading again`,
      );
    }
  }
}

/** How often a run on a device's sign-in looks again for a device with
 * room while none has. */
const DEVICE_LOGIN_RECHECK_MS = 60_000;

/** When the provider's default pasted subscription token (`subscription-key`)
 * comes back from its usage limit, epoch ms; null when it is not held. */
async function pastedSubscriptionHoldInTx(
  tx: TransactionSql,
  args: { organizationId: string; modelProvider: string | null },
): Promise<number | null> {
  if (args.modelProvider === null) return null;
  const rows = await tx<{ heldUntilMs: number }[]>`
    SELECT h.held_until_ms::float8 AS "heldUntilMs"
    FROM app.provider_credentials c
    JOIN app.usage_limit_holds h
      ON h.org_id = c.org_id AND h.credential_id = c.id AND h.device_id = ''
    WHERE c.org_id = ${args.organizationId}
      AND c.provider_slug = ${args.modelProvider}
      AND c.is_default AND c.status = 'active'
      AND c.auth_method = 'subscription-key'
      AND h.held_until_ms > ${Date.now()}
    LIMIT 1
  `;
  return rows[0]?.heldUntilMs ?? null;
}

/** What a claim reads of the organization's connected devices before its
 * transaction (the hub answers outside it). */
interface DeviceRoom {
  /** For a run a host refused (`TASK-R85`). */
  devices?: WorkerFacts['devices'];
  /** For a run on a device's own sign-in (`TASK-R87`). */
  deviceLogin?: DeviceLoginRoom;
  /** For a run of a device-only agent (`TASK-R91`). */
  deviceOnly?: DeviceLoginRoom;
  /** For a run of a server-only agent: its workers placed on a device
   * (`TASK-R91`). */
  serverOnly?: ReadonlySet<string>;
}

/** Whether a device holds its own sign-in for a harness, as the hub reports
 * (`logins`; a hub older than device sign-ins reports none). */
export function deviceHoldsLogin(logins: unknown, harness: string): boolean {
  return (
    Array.isArray(logins) &&
    logins.some(
      (entry: unknown) =>
        entry !== null &&
        typeof entry === 'object' &&
        Reflect.get(entry, 'harness') === harness,
    )
  );
}

/**
 * Whether a connected device can run a harness's turns: a Docker device runs
 * every harness its runtime image carries, a raw device the ones it reported
 * finding on its host (services/sandbox/docs/raw.md). Read defensively: a
 * hub older than raw devices reports neither field.
 */
export function deviceRunsHarness(platform: unknown, harness: string): boolean {
  if (platform === null || typeof platform !== 'object') return true;
  if (Reflect.get(platform, 'runtime') !== 'raw') return true;
  const harnesses: unknown = Reflect.get(platform, 'harnesses');
  if (!Array.isArray(harnesses)) return false;
  return harnesses.some(
    (entry: unknown) =>
      entry !== null &&
      typeof entry === 'object' &&
      Reflect.get(entry, 'id') === harness,
  );
}

/**
 * Where the organization's connected devices have room now
 * ({@link WorkerFacts.devices}), for a run a sandbox host refused, as the
 * sandbox hub answers the device settings. Asked before the claim's
 * transaction, which holds no lock while the hub answers, and only for a run
 * with a refusal whose organization has a device. Undefined otherwise, and
 * when the hub does not answer: the claim then knows of no device room.
 */
async function readDeviceRoom(
  sql: Sql,
  args: { organizationId: string; runId: string },
): Promise<DeviceRoom> {
  const rows = await sql<
    {
      ask: boolean;
      harness: string;
      refused: boolean;
      loginCredential: string | null;
      placement: string | null;
    }[]
  >`
    SELECT EXISTS (
      SELECT 1 FROM app.sandbox_devices d
      WHERE d.org_id = r.org_id AND d.revoked_at_ms IS NULL
    ) AS ask, r.harness,
    (
      SELECT a.placement FROM app.project_agents a
      WHERE a.id = r.agent_id AND a.org_id = r.org_id
    ) AS placement,
    cardinality(r.host_refused_session_ids) > 0 AS refused,
    (
      SELECT c.id FROM app.provider_credentials c
      WHERE c.org_id = r.org_id AND c.provider_slug = r.model_provider
        AND c.is_default AND c.status = 'active'
        AND c.auth_method = 'device-login'
      LIMIT 1
    ) AS "loginCredential"
    FROM app.project_agent_runs r
    WHERE r.id = ${args.runId} AND r.org_id = ${args.organizationId}
  `;
  const row = rows[0];
  if (row === undefined) return {};
  const runsOn = row.placement ?? 'any';
  // An agent kept on the server takes no device's sign-in: its run meets
  // the conflict at its start, where the person reading it learns why
  // (TASK-R91).
  const login = runsOn === 'server' ? null : (row.loginCredential ?? null);
  const deviceOnly = runsOn === 'device' && login === null;
  // A run on a device's sign-in, or of a device-only agent, can start
  // nowhere but on such a device: with none to ask, it waits for one.
  const nowhere: DeviceLoginRoom = NO_DEVICE_ROOM;
  const waitsNowhere = (): DeviceRoom =>
    login !== null
      ? { deviceLogin: nowhere }
      : deviceOnly
        ? { deviceOnly: nowhere }
        : {};
  if (!row.ask) return waitsNowhere();
  if (!row.refused && login === null && runsOn === 'any') return {};
  const harness = installedHarness(row.harness);
  let hub: Awaited<ReturnType<typeof sandboxDevices>>;
  try {
    hub = await sandboxDevices(args.organizationId);
  } catch (error) {
    console.warn(
      `[task-agent] device room for run ${args.runId} unavailable — claiming without it`,
      error,
    );
    return waitsNowhere();
  }
  const placedOn = (deviceIds: ReadonlySet<string>) =>
    new Set(
      (hub.placements ?? [])
        .filter((placement) => deviceIds.has(placement.deviceId))
        .map((placement) => placement.sessionId),
    );
  const out: DeviceRoom = {};
  if (runsOn === 'server') {
    const onDevice = new Set(
      (hub.placements ?? []).map((placement) => placement.sessionId),
    );
    if (onDevice.size > 0) out.serverOnly = onDevice;
  }
  if (deviceOnly) {
    const runs = hub.devices.filter((device) =>
      deviceRunsHarness(device.platform, harness),
    );
    out.deviceOnly = {
      workers: placedOn(new Set(runs.map((device) => device.deviceId))),
      room: runs.some((device) => (device.freeSlots ?? 0) > 0),
      heldUntilMs: null,
      held: [],
    };
  }
  if (row.refused && runsOn !== 'server') {
    // A raw device runs only the harnesses it found installed: one without
    // the run's has no room for it, however many slots it has free.
    const roomy = new Set(
      hub.devices
        .filter(
          (device) =>
            (device.freeSlots ?? 0) > 0 &&
            deviceRunsHarness(device.platform, harness),
        )
        .map((device) => device.deviceId),
    );
    out.devices = { room: roomy.size > 0, workers: placedOn(roomy) };
  }
  if (login !== null) {
    const holds = await readUsageLimitHolds(sql, {
      organizationId: args.organizationId,
      credentialId: login,
    });
    const signedIn = hub.devices.filter(
      (device) =>
        deviceRunsHarness(device.platform, harness) &&
        deviceHoldsLogin(device.logins, harness),
    );
    const open = signedIn.filter((device) => !holds.has(device.deviceId));
    const held = signedIn
      .filter((device) => holds.has(device.deviceId))
      .map((device) => device.deviceId);
    const resets = held
      .map((deviceId) => holds.get(deviceId)?.heldUntilMs)
      .filter((value): value is number => value !== undefined);
    out.deviceLogin = {
      workers: placedOn(new Set(open.map((device) => device.deviceId))),
      room: open.some((device) => (device.freeSlots ?? 0) > 0),
      heldUntilMs: resets.length === 0 ? null : Math.min(...resets),
      held,
    };
  }
  return out;
}

async function claimInTx(
  tx: TransactionSql,
  args: { organizationId: string; runId: string; execId: string },
  room: DeviceRoom,
): Promise<WorkerClaim | null> {
  const agents = await tx<{ agentId: string }[]>`
    SELECT agent_id AS "agentId" FROM app.project_agent_runs
    WHERE id = ${args.runId} AND org_id = ${args.organizationId}
  `;
  const agentId = agents[0]?.agentId;
  if (agentId === undefined) return null;
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended('agent-workers:' || ${agentId}, 0))
  `;
  // The same lock as every reserve, resume and release of the organization:
  // the slots counted below cannot change until this claim commits.
  await lockOrgAdmission(tx, args.organizationId);
  const runs = await tx<ClaimedRun[]>`
    SELECT agent_id AS "agentId", task_id AS "taskId",
           project_id AS "projectId", started_by AS "startedBy",
           session_id AS "sessionId",
           session_claimed_at_ms::float8 AS "claimedAt",
           model, model_provider AS "modelProvider",
           ${tx.unsafe(WOKEN_RUN_SQL)} AS woken,
           host_refused_session_ids AS "hostRefused"
    FROM app.project_agent_runs
    WHERE id = ${args.runId} AND org_id = ${args.organizationId}
      AND status = 'queued' AND exec_id = ${args.execId}
      AND waiting_for_capacity_at_ms IS NULL
    FOR UPDATE
  `;
  const run = runs[0];
  if (run === undefined) return null;

  // A model the provider called at capacity is waited for before any
  // worker is taken: the run would only launch into the same refusal.
  const capacity = await admitModelCapacityInTx(tx, {
    organizationId: args.organizationId,
    modelProvider: run.modelProvider,
    model: run.model,
    runId: args.runId,
  });
  if (!capacity.admitted) {
    await parkAgentRunInTx(tx, {
      runId: args.runId,
      execId: args.execId,
      reason: 'model_capacity',
      wakeAfterMs: Math.max(1_000, capacity.wakeAtMs - Date.now()),
    });
    return { parked: 'model_capacity' };
  }

  // A pasted subscription token at its usage limit is held for every run
  // on it until it resets: no other sign-in can take the run (TASK-R87).
  const pastedHold = await pastedSubscriptionHoldInTx(tx, {
    organizationId: args.organizationId,
    modelProvider: run.modelProvider,
  });
  if (pastedHold !== null) {
    await parkAgentRunInTx(tx, {
      runId: args.runId,
      execId: args.execId,
      reason: 'usage_limit',
      wakeAfterMs: Math.max(1_000, pastedHold - Date.now()),
    });
    return { parked: 'usage_limit' };
  }

  const base = await runFamilyBase(tx, args.organizationId, run);
  const facts: WorkerFacts = {
    ...(await readWorkerFacts(tx, {
      organizationId: args.organizationId,
      runId: args.runId,
      base,
      run,
      devices: room.devices,
    })),
    ...(room.deviceLogin !== undefined
      ? { deviceLogin: room.deviceLogin }
      : {}),
    ...(room.deviceOnly !== undefined ? { deviceOnly: room.deviceOnly } : {}),
    ...(room.serverOnly !== undefined ? { serverOnly: room.serverOnly } : {}),
  };
  const choice = chooseWorker(facts);
  if ('wait' in choice) {
    const heldUntilMs = room.deviceLogin?.heldUntilMs ?? null;
    await parkAgentRunInTx(tx, {
      runId: args.runId,
      execId: args.execId,
      reason: choice.wait,
      // Woken when the earliest sign-in resets, or to look for a device with
      // room again; the other waits are woken when a worker frees.
      ...(choice.wait === 'usage_limit' && heldUntilMs !== null
        ? { wakeAfterMs: Math.max(1_000, heldUntilMs - Date.now()) }
        : choice.wait === 'device_login' || choice.wait === 'device'
          ? { wakeAfterMs: DEVICE_LOGIN_RECHECK_MS }
          : {}),
    });
    return { parked: choice.wait };
  }
  const now = Date.now();
  await tx`
    UPDATE app.project_agent_runs SET
      session_id = ${choice.sessionId}, session_claimed_at_ms = ${now},
      waiting_reason = NULL, updated_at_ms = ${now}
    WHERE id = ${args.runId}
  `;
  const moved = choice.sessionId !== run.sessionId;
  if (moved) {
    // The run's card names its worker.
    await emitTaskRunHint(tx, {
      organizationId: args.organizationId,
      taskId: run.taskId,
    });
  }
  return { ...choice, moved };
}

/**
 * Why a run that has not started yet waits for a worker, or will when it
 * starts, as far as can be told now: its park's reason once it is parked,
 * else what its claim would decide if it ran now (no worker free and no
 * slot left, or only a worker being destroyed). Null when it is working or
 * would find a worker. A read that locks and claims nothing, made after the
 * start commits: an automation or a manager agent that started the run
 * learns it is not working yet, while the run's own claim decides when it
 * starts.
 */
export async function predictWorkerWait(
  sql: Sql | TransactionSql,
  args: { organizationId: string; runId: string },
): Promise<AgentRunWaitingReason | null> {
  const runs = await sql<
    (ClaimedRun & { status: string; parked: boolean; reason: string | null })[]
  >`
    SELECT agent_id AS "agentId", task_id AS "taskId",
           project_id AS "projectId", started_by AS "startedBy",
           session_id AS "sessionId",
           session_claimed_at_ms::float8 AS "claimedAt", status,
           model, model_provider AS "modelProvider",
           waiting_for_capacity_at_ms IS NOT NULL AS parked,
           waiting_reason AS reason,
           ${sql.unsafe(WOKEN_RUN_SQL)} AS woken,
           host_refused_session_ids AS "hostRefused"
    FROM app.project_agent_runs
    WHERE id = ${args.runId} AND org_id = ${args.organizationId}
  `;
  const run = runs[0];
  if (run === undefined || run.status !== 'queued') return null;
  if (run.parked) {
    return isAgentRunWaitingReason(run.reason) ? run.reason : null;
  }
  const hold = await readModelCapacityHold(sql, {
    organizationId: args.organizationId,
    modelProvider: run.modelProvider,
    model: run.model,
  });
  if (hold !== null && hold.heldUntilMs > Date.now()) return 'model_capacity';
  const base = workerFamilyBase(run.agentId, run.sessionId);
  const choice = chooseWorker(
    await readWorkerFacts(sql, {
      organizationId: args.organizationId,
      runId: args.runId,
      base,
      run,
    }),
  );
  return 'wait' in choice ? choice.wait : null;
}

/** The family the run works in: the one its kick chose, unless its starter
 * may no longer edit the project — then that member's own, so what a
 * confined run leaves behind never reaches a standing worker. */
async function runFamilyBase(
  tx: Sql | TransactionSql,
  organizationId: string,
  run: ClaimedRun,
): Promise<string> {
  const current = projectAgentWorker(run.agentId, run.sessionId);
  if (current === null) return run.sessionId;
  if (current.scope === 'member') return current.base;
  return sessionIdForAgentRun(tx, {
    organizationId,
    projectId: run.projectId,
    agentId: run.agentId,
    startedBy: run.startedBy,
  });
}

async function readWorkerFacts(
  tx: Sql | TransactionSql,
  args: {
    organizationId: string;
    runId: string;
    base: string;
    run: ClaimedRun;
    devices?: WorkerFacts['devices'];
  },
): Promise<WorkerFacts> {
  const { organizationId, runId, base, run, devices } = args;
  const now = Date.now();
  const inFamily = (sessionId: string) =>
    projectAgentWorker(run.agentId, sessionId)?.base === base;

  const rows = await tx<
    { sessionId: string; status: string; pinned: boolean }[]
  >`
    SELECT DISTINCT ON (session_id) session_id AS "sessionId", status, pinned
    FROM app.sandbox_sessions
    WHERE org_id = ${organizationId} AND owner_type = 'project_agent'
      AND owner_id = ${run.agentId}
      AND status = ANY(${[...SANDBOX_SESSION_LIVE_STATUSES]})
    ORDER BY session_id, created_at_ms DESC
  `;
  const family = rows.filter((row) => inFamily(row.sessionId));
  const sessionIds = family.map((row) => row.sessionId);
  const destroys = await sessionDestroyStates(tx, organizationId, sessionIds);

  // Held by another run of the agent: one working there, or one that
  // claimed it and has not started yet. A run that has not claimed holds no
  // worker, though its kick (or its wake) names its family's first worker:
  // every kick names that one, so counting the name would send a task's
  // next run away from its own worker, and a burst of starts to new
  // workers, whenever another start came a moment earlier. The name still
  // guards the worker against an idle release (`SBX-R19`). A start by an
  // image that never claims shares worker 1 with a claim while both images
  // serve; the per-session limit on processes bounds that.
  const others = await tx<{ sessionId: string }[]>`
    SELECT session_id AS "sessionId" FROM app.project_agent_runs
    WHERE org_id = ${organizationId} AND agent_id = ${run.agentId}
      AND id <> ${runId} AND engine = 'harness'
      AND (status = 'running'
        OR (status = 'queued' AND waiting_for_capacity_at_ms IS NULL
          AND session_claimed_at_ms IS NOT NULL))
  `;
  // A process an ended run of another task left running there (its drain
  // died with the CLI alive): another task's run must not share the
  // worker's memory and files with it.
  const leftovers =
    sessionIds.length === 0
      ? []
      : await tx<{ sessionId: string }[]>`
          SELECT DISTINCT o.session_id AS "sessionId"
          FROM app.sandbox_session_ops o
          JOIN app.project_agent_runs r
            ON r.org_id = o.org_id AND r.session_id = o.session_id
           AND r.exec_id = o.exec_id
          WHERE o.org_id = ${organizationId}
            AND o.session_id = ANY(${sessionIds})
            AND o.kind = ${TASK_AGENT_OP_KIND} AND o.status = 'running'
            AND r.status IN ('settled', 'failed', 'cancelled')
            AND r.task_id <> ${run.taskId}
        `;

  const previous = await tx<{ sessionId: string }[]>`
    SELECT session_id AS "sessionId" FROM app.project_agent_runs
    WHERE org_id = ${organizationId} AND task_id = ${run.taskId}
      AND agent_id = ${run.agentId} AND id <> ${runId}
      AND engine = 'harness' AND launched_at_ms IS NOT NULL
    ORDER BY seq DESC
    LIMIT 1
  `;

  // Workers whose last launched run failed or was cancelled a short while
  // ago, while that run's task has launched none since: kept for its retry.
  const held = await tx<{ sessionId: string; taskId: string }[]>`
    SELECT r.session_id AS "sessionId", r.task_id AS "taskId"
    FROM app.project_agent_runs r
    WHERE r.org_id = ${organizationId} AND r.agent_id = ${run.agentId}
      AND r.engine = 'harness'
      AND r.started_at_ms > ${now - AGENT_RUN_MAX_LIFETIME_MS - WORKER_TASK_HOLD_MS}
      AND r.status IN ('failed', 'cancelled')
      AND r.launched_at_ms IS NOT NULL
      AND r.settled_at_ms > ${now - WORKER_TASK_HOLD_MS}
      AND NOT EXISTS (
        SELECT 1 FROM app.project_agent_runs later
        WHERE later.org_id = r.org_id AND later.session_id = r.session_id
          AND later.engine = 'harness'
          AND later.seq > r.seq AND later.launched_at_ms IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM app.project_agent_runs later
        WHERE later.task_id = r.task_id AND later.seq > r.seq
          AND later.launched_at_ms IS NOT NULL
      )
  `;

  const room = await workerRoom(tx, organizationId, { id: runId, ...run });
  const previousSession = previous[0]?.sessionId;
  return {
    agentId: run.agentId,
    taskId: run.taskId,
    base,
    ...(run.claimedAt !== null && inFamily(run.sessionId)
      ? { claimed: run.sessionId }
      : {}),
    occupied: new Set([
      ...others.map((row) => row.sessionId),
      ...leftovers.map((row) => row.sessionId),
    ]),
    workers: family.map((row) => ({
      sessionId: row.sessionId,
      worker: projectAgentWorker(run.agentId, row.sessionId)?.worker ?? 1,
      warm:
        row.pinned ||
        row.status === 'creating' ||
        row.status === 'active' ||
        row.status === 'degraded',
      destroyPending: destroys.get(row.sessionId) === 'pending',
    })),
    ...(previousSession !== undefined && inFamily(previousSession)
      ? { previous: previousSession }
      : {}),
    heldFor: new Map(held.map((row) => [row.sessionId, row.taskId])),
    room,
    refused: new Set(run.hostRefused),
    ...(devices !== undefined ? { devices } : {}),
  };
}

/**
 * The agent-worker slots left for one claim: the budget's cap, less the
 * workers holding a slot, less the runs that have claimed a worker that
 * holds none yet (each takes one at its start). A claim never opens or
 * wakes a worker the organization has no slot for, so a burst of starts
 * opens no more workspaces than can run.
 *
 * A start that has not waited also leaves the room to every run a wake
 * restarted and that has not claimed yet: the wake chose that run, in the
 * fair order, for the room a worker freed, and the start waits behind it
 * rather than taking that room in the moment before the woken run's claim
 * (`TASK-R25`). Woken runs do not count one another: their claims take the
 * room in the order their turns run, as the wakes queued them.
 */
async function workerRoom(
  tx: Sql | TransactionSql,
  organizationId: string,
  run: { id: string; woken: boolean },
): Promise<number> {
  const { cap, inFlight } = await projectSessionRoom(tx, organizationId);
  const ahead = await tx<{ pending: number; woken: number }[]>`
    SELECT
      count(*) FILTER (
        WHERE r.session_claimed_at_ms IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM app.sandbox_sessions s
            WHERE s.org_id = r.org_id AND s.session_id = r.session_id
              AND (s.status IN ('creating', 'active', 'degraded')
                OR (s.status = 'stopped' AND s.pinned))
          )
      )::int AS pending,
      count(*) FILTER (WHERE ${tx.unsafe(WOKEN_RUN_SQL)})::int AS woken
    FROM app.project_agent_runs r
    WHERE r.org_id = ${organizationId} AND r.id <> ${run.id}
      AND r.status = 'queued' AND r.waiting_for_capacity_at_ms IS NULL
  `;
  const pending = ahead[0]?.pending ?? 0;
  const woken = run.woken ? 0 : (ahead[0]?.woken ?? 0);
  return cap - inFlight - pending - woken;
}

/** A parked run, as its park returns it. */
export interface ParkedAgentRun {
  organizationId: string;
  taskId: string;
  agentId: string;
  execId: string;
}

/**
 * Park a run that found no room: back to `queued`, stamped as waiting
 * (`waiting_for_capacity_at_ms`) with why (`waiting_reason`), until a wake
 * restarts it. Nothing is spent and no attempt is used. The run gives its
 * worker back in the same write: it names its family's first worker again
 * (the provisional workspace a kick writes) and holds no claim, so a
 * parked run never keeps a worker another run could use, and an image that
 * knows nothing of workers wakes it into the family's first workspace, as
 * it always did. Undefined when the run is no longer where the caller left
 * it (another exec, or another status).
 *
 * A run its sandbox host refused (`host`, not an exec refusal) also adds
 * the worker it was refused in to `host_refused_session_ids`, once, for as
 * long as the run lives, and moves it last, so the list ends with the
 * latest refusal: its next claims take a worker that needs no such host
 * first ({@link chooseWorker}, `TASK-R85`). When that host also named the
 * run's place in its line (`wakeAfterMs`), the run keeps the place while it
 * waits ({@link keepAgentRunPlace}).
 */
export async function parkAgentRunInTx(
  tx: TransactionSql,
  args: {
    runId: string;
    execId: string;
    /** The sandbox host said when the run's place in line comes up: it is
     * woken then rather than at the watchdog's next tick. */
    wakeAfterMs?: number;
    /** The run had launched and its workspace's runtime refused the exec
     * (`EXEC_LIMIT`): it goes back to `queued` without its launch stamp,
     * onto a fresh exec. */
    execRefused?: boolean;
    reason?: AgentRunWaitingReason;
  },
): Promise<ParkedAgentRun | undefined> {
  const now = Date.now();
  const execRefused = args.execRefused === true;
  const hostRefused = args.reason === 'host' && !execRefused;
  // Every expression reads the row as it was: `session_id` is still the
  // worker the run claimed, before it names its family's first again below.
  const rows = await tx<(ParkedAgentRun & { sessionId: string })[]>`
    UPDATE app.project_agent_runs SET
      status = 'queued',
      exec_id = ${execRefused ? randomUUID() : args.execId},
      launched_at_ms = CASE WHEN ${execRefused}
        THEN NULL ELSE launched_at_ms END,
      waiting_for_capacity_at_ms = ${now},
      waiting_reason = ${args.reason ?? null},
      session_claimed_at_ms = NULL,
      host_refused_session_ids = CASE WHEN ${hostRefused}
        THEN array_append(
          array_remove(host_refused_session_ids, session_id), session_id)
        ELSE host_refused_session_ids END,
      updated_at_ms = ${now}
    WHERE id = ${args.runId} AND exec_id = ${args.execId}
      AND status = ${execRefused ? 'running' : 'queued'}
    RETURNING org_id AS "organizationId", task_id AS "taskId",
      agent_id AS "agentId", exec_id AS "execId", session_id AS "sessionId"
  `;
  const row = rows[0];
  if (row === undefined) return undefined;
  const base = workerFamilyBase(row.agentId, row.sessionId);
  if (base !== row.sessionId) {
    await tx`
      UPDATE app.project_agent_runs SET session_id = ${base}
      WHERE id = ${args.runId}
    `;
  }
  // The card now reads why the run waits, not "Queued".
  await emitTaskRunHint(tx, row);
  if (args.wakeAfterMs !== undefined && args.wakeAfterMs > 0) {
    await addJobInTx(
      tx,
      'task.agent_park_wake',
      {
        organizationId: row.organizationId,
        runId: args.runId,
        execId: row.execId,
      },
      { startAfter: new Date(now + args.wakeAfterMs) },
    );
    // The place is the host's for as long as the run asks again in time,
    // and the start that asks may wait for a start slot well past that.
    if (hostRefused) {
      await addJobInTx(
        tx,
        'task.agent_keep_place',
        {
          organizationId: row.organizationId,
          runId: args.runId,
          sessionId: row.sessionId,
        },
        {
          startAfter: new Date(now + ROOM_PLACE_RENEW_MS),
          singletonKey: `${args.runId}:${row.sessionId}`,
        },
      );
    }
  }
  return {
    organizationId: row.organizationId,
    taskId: row.taskId,
    agentId: row.agentId,
    execId: row.execId,
  };
}

/**
 * Keep the place a run holds in its sandbox host's first-come line while
 * the run waits for that host (`task.agent_keep_place`, every
 * {@link ROOM_PLACE_RENEW_MS} from its park). The spawner drops a waiter
 * that has not asked again within twice its hint and 15 s, and the run asks
 * again only when a start slot takes its turn job, which under load comes
 * later: the run would lose its place to every create that asked meanwhile.
 *
 * Renewed only while the run still waits for the worker it was last refused
 * in: parked or woken for that refusal, or claimed that worker again and not
 * launched yet. A run that launched, ended, took another worker or waits for
 * something else (its model, its organization's limit) renews nothing, and
 * its place lapses as it always did. Neither does one the spawner no longer
 * keeps in line (a 404): a renewal never puts a waiter back.
 */
export async function keepAgentRunPlace(
  sql: Sql,
  args: { organizationId: string; runId: string; sessionId: string },
): Promise<void> {
  const waiting = await sql<{ id: string }[]>`
    SELECT id FROM app.project_agent_runs
    WHERE id = ${args.runId} AND org_id = ${args.organizationId}
      AND status = 'queued' AND deadline_at_ms > ${Date.now()}
      AND host_refused_session_ids[cardinality(host_refused_session_ids)]
        = ${args.sessionId}
      AND CASE WHEN session_claimed_at_ms IS NULL
        THEN waiting_reason = 'host'
        ELSE session_id = ${args.sessionId} END
  `;
  if (waiting.length === 0) return;
  try {
    if (!(await renewSessionPlace(args.sessionId))) return;
  } catch (error) {
    // The next renewal is still in time: the place outlasts one that failed.
    console.warn(
      `[task-agent] renewing the place of run ${args.runId} in its sandbox host's line failed:`,
      error,
    );
  }
  await addJobInTx(sql, 'task.agent_keep_place', args, {
    startAfter: new Date(Date.now() + ROOM_PLACE_RENEW_MS),
    singletonKey: `${args.runId}:${args.sessionId}`,
  });
}

/**
 * The deadline a run works to once it launches. Waiting for a worker does
 * not use up its working time: a run that has never launched gets its full
 * working time from now — at most a day after its kick — while how long it
 * may wait stays bounded by its kick's deadline (a parked run past it fails
 * as having waited too long). A run that has launched keeps its deadline.
 */
export function agentRunWorkDeadline(
  run: { deadlineAt: number; startedAt: number; launchedAt: number | null },
  now: number,
): number {
  if (run.launchedAt !== null) return run.deadlineAt;
  return Math.max(
    run.deadlineAt,
    Math.min(
      now + TASK_AGENT_RUN_DEADLINE_MS,
      run.startedAt + AGENT_RUN_MAX_LIFETIME_MS,
    ),
  );
}
