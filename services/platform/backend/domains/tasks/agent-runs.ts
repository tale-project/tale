import { randomUUID } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import {
  isAgentRunWaitingReason,
  type AgentRunWaitingReason,
} from '../../../lib/shared/agent-run-waiting.ts';
import { parseRunStarter } from '../../../lib/shared/run-starter.ts';
import { sessionCancelExec } from '../../core/node_only/sandbox/helpers/session_client.ts';
import { BROKER_RATE_LIMIT_COOLDOWN_MS } from '../../core/provider_credentials/broker_pool.ts';
import { TASK_AGENT_OP_KIND } from '../../core/sandbox/session_constants.ts';
import {
  projectAgentWorker,
  workerFamilyBase,
} from '../../core/sandbox/session_naming.ts';
import {
  dropPartialTaskMention,
  type MentionSource,
  relabelTaskMentions,
} from '../../core/tasks/mentions.ts';
import {
  AUTO_RETRY_MAX_ATTEMPTS,
  resourceExhaustedRetryDelayMs,
  isAutoRetryableFailure,
  resolveAutoRetryBudget,
} from '../../core/tasks/task_auto_retry.ts';
import { toJson } from '../../db/sql.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { currentMentionNames } from '../collab/mention-directory.ts';
import { ProjectError } from '../projects/service.ts';
import {
  STANDARD_AGENT_REFUSAL_CODES,
  standardAgentServingForKick,
  type StandardAgentEngine,
} from '../projects/standard-agent.ts';
import { revokeSessionGatewayKeys } from '../sandbox/gateway-keys.ts';
import { agentReachesProject } from './dispatch-reach.ts';
import { TaskError } from './errors.ts';
import { loadTaskRetryHistory } from './kick-plan.ts';
import {
  clearModelCapacityHoldInTx,
  MODEL_CAPACITY_MAX_WAIT_MS,
  PARKED_ON_HELD_MODEL_SQL,
  recordModelCapacityRefusalInTx,
  renewModelCapacityProbeInTx,
} from './model-capacity-holds.ts';
import { readReviewBatch, reviewBatchFeedback } from './review-batch-store.ts';
import { sessionIdForAgentRun } from './run-authority.ts';
import {
  announceAgentRunFailed,
  withdrawAgentRunFailedNotices,
} from './run-failure-notice.ts';
import type { RunInstructionsSnapshot } from './run-instructions.ts';
import {
  assertTaskAutomationEnabled,
  lockTaskRunStart,
  readInPlaceRetryState,
} from './run-start.ts';
import { recordRunTerminalInTx } from './slot-wakes.ts';
import { recordUsageLimitHold, usageLimitTarget } from './usage-limit-holds.ts';

/**
 * The project-agent run ledger over PG — the 0.5 twin of
 * `convex/tasks/agent_runs.ts`: the terminal transitions (the turn host's
 * settle/fail marks, the watchdog's deadline fail, the cancel) each ride
 * ONE `UPDATE … WHERE status IN (live) RETURNING` election with the
 * provenance entry in the same transaction; the capacity-park claim
 * (clearing `waiting_for_capacity_at_ms` IS the single-winner election —
 * the release-edge wake and the watchdog both claim before scheduling, so
 * one run never gets two concurrent starts); `launched_at` distinct from
 * `started_at` (a parked-out run must never pass for one that worked
 * hours); and the kick that turns an agent-owned task's move to
 * `in_progress` into a queued run + a `task.agent_turn` job; and the
 * exec-fenced launch (`queued` → `running`). The turn host's other
 * non-terminal marks (broker token, park, rotate) live on its shim
 * (`agent-turn-shim.ts`).
 *
 * Every write that changes what a task's run looks like — queued, launched,
 * parked, woken, settled, failed, cancelled — hints the task
 * ({@link emitTaskRunHint}), so an open task follows its run without asking
 * again: the run strip, the run rows of the activity list and the board's
 * indicators all key under the task entity.
 */

/** How long a run may wait from its kick, and how long it works once it
 * has launched (`agentRunWorkDeadline` in `agent-workers.ts`). */
export const TASK_AGENT_RUN_DEADLINE_MS = 12 * 60 * 60 * 1000;

/**
 * Tell every open view of the task that its run changed. The run card used
 * to poll for this every two seconds while a task was open, and the run rows
 * of the activity list had no signal at all: a run that failed kept reading
 * "Queued" there until the page was reloaded.
 */
export async function emitTaskRunHint(
  db: Sql | TransactionSql,
  run: { organizationId: string; taskId: string },
): Promise<void> {
  await emitHintInTx(db, {
    orgId: run.organizationId,
    entity: 'task',
    entityId: run.taskId,
  });
}

/** How a run executes: on the engine a chat reply runs on, or as a coding
 * harness in the agent's sandbox. */
export type AgentRunEngine = StandardAgentEngine;

/** What a native pass of a run handed to the harness: why it could not
 * finish, and the brief for its successor. */
export interface AgentRunHandoff {
  reason: string;
  brief: string;
}

/** The job that starts a run of this engine. */
export function agentRunJobName(
  engine: AgentRunEngine,
): 'task.agent_native' | 'task.agent_turn' {
  return engine === 'native' ? 'task.agent_native' : 'task.agent_turn';
}

export interface AgentRunRow {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  agentId: string;
  execId: string;
  sessionId: string;
  status: string;
  /** The runtime the run executes on — or, for a native run, hands over to. */
  harness: string;
  /** Which engine drives the run now (migration 0201). */
  engine: AgentRunEngine;
  /** The run's transcript thread, once a native run has opened it. */
  threadId: string | null;
  model: string;
  modelProvider: string | null;
  error: string | null;
  /** The producer's classification of a failed run (`TaskRunFailureCode`);
   * null on a run that did not fail and on rows failed before the column. */
  failureCode: string | null;
  resultText: string | null;
  resultMessageId: string | null;
  trigger: string | null;
  feedback: string | null;
  waitingForCapacityAt: number | null;
  /** Why the run waits (migration 0168) — only while it is parked; null
   * otherwise, and on a park that kept no reason. */
  waitingReason: AgentRunWaitingReason | null;
  /** When the run took its worker (migration 0168); null while it holds
   * none — before its start claimed one, and after a park gave it back. */
  sessionClaimedAt: number | null;
  agentSessionId: string | null;
  startedBy: string;
  startedAt: number;
  launchedAt: number | null;
  deadlineAt: number;
  settledAt: number | null;
  /** Who put the agent to work when no person pressed Start (0139, 0206). */
  startedVia: 'automation' | 'agent' | 'dispatch' | null;
  /** The automation run, or the delegating agent run. */
  startedViaRunId: string | null;
  startedViaNodeId: string | null;
  startedViaAutomation: string | null;
  startedViaAgentId: string | null;
  /** What the run's latest turn was handed (migration 0209); null before
   * its first turn started. */
  instructionsSnapshot: RunInstructionsSnapshot | null;
}

/** The read's name for `app.project_agent_runs`: none, or its alias `r`. A
 * closed list, so no identifier ever reaches the SQL text from a caller. */
type RunTableAlias = '' | 'r';

/** Whether a run is parked — queued, and stamped as waiting for room — as
 * SQL over `app.project_agent_runs`: the predicate every read of a waiting
 * run shares, nested through `sql.unsafe`. */
export function parkedRunSql(alias: RunTableAlias = ''): string {
  const column = alias === '' ? '' : `${alias}.`;
  return `(${column}status = 'queued'
    AND ${column}waiting_for_capacity_at_ms IS NOT NULL)`;
}

/** A run's waiting reason as every read shows it: only while the run is
 * parked ({@link parkedRunSql}). The reason a woken run keeps until its
 * claim (its place in line) is never shown. */
export function parkedWaitingReasonSql(alias: RunTableAlias = ''): string {
  const column = alias === '' ? '' : `${alias}.`;
  return `CASE WHEN ${parkedRunSql(alias)} THEN ${column}waiting_reason END`;
}

const RUN_COLUMNS = `
  id, org_id AS "organizationId", project_id AS "projectId",
  task_id AS "taskId", agent_id AS "agentId", exec_id AS "execId",
  session_id AS "sessionId", status, harness, engine,
  thread_id AS "threadId", model,
  model_provider AS "modelProvider", error, failure_code AS "failureCode",
  result_text AS "resultText",
  result_message_id AS "resultMessageId", trigger, feedback,
  waiting_for_capacity_at_ms::float8 AS "waitingForCapacityAt",
  ${parkedWaitingReasonSql()} AS "waitingReason",
  session_claimed_at_ms::float8 AS "sessionClaimedAt",
  agent_session_id AS "agentSessionId", started_by AS "startedBy",
  started_at_ms::float8 AS "startedAt", launched_at_ms::float8 AS "launchedAt",
  deadline_at_ms::float8 AS "deadlineAt", settled_at_ms::float8 AS "settledAt",
  started_via AS "startedVia", started_via_run_id AS "startedViaRunId",
  started_via_node_id AS "startedViaNodeId",
  started_via_automation AS "startedViaAutomation",
  started_via_agent_id AS "startedViaAgentId",
  instructions_snapshot AS "instructionsSnapshot"
`;

/**
 * The worker a run works in, as its number among its agent's workers (or
 * the member's, for a run a member started): only while it holds one —
 * running, or queued with a claim and not parked. Undefined otherwise: a
 * run that has not started yet, waits, or has ended names no worker.
 */
export function agentRunWorkerNumber(run: {
  agentId: string;
  sessionId: string;
  status: string;
  sessionClaimedAt: number | null;
  waitingForCapacityAt: number | null;
}): number | undefined {
  const holds =
    run.status === 'running' ||
    (run.status === 'queued' &&
      run.sessionClaimedAt !== null &&
      run.waitingForCapacityAt === null);
  return holds
    ? projectAgentWorker(run.agentId, run.sessionId)?.worker
    : undefined;
}

/** How a run was kicked — the `trigger` column (migrations 0021, 0139,
 * 0206). */
export type TaskAgentRunTrigger =
  | 'manual'
  | 'mention'
  | 'auto_retry'
  | 'automation'
  | 'delegated'
  | 'dispatch';

/**
 * Who put a project agent to work when no person pressed Start (0139): an
 * automation run's `task.start_agent` step, another project agent's run
 * through the `task_start_agent` tool, or the project's dispatch (0206): a
 * pass that started ready work, or a standing role's occurrence. Kept on
 * the run and on its auto-retries, never on a person's own later kick.
 */
export type StartedVia =
  | {
      kind: 'automation';
      /** The automation run whose step started it. */
      runId: string;
      /** The step (node) id — with the run and the task, the slot receipt. */
      nodeId: string;
      /** The automation's name, kept for display once the run is gone. */
      automation: string;
    }
  | {
      kind: 'agent';
      /** The delegating agent's run. */
      runId: string;
      /** The delegating project agent. */
      agentId: string;
    }
  | {
      kind: 'dispatch';
      /** The dispatch pass that started it, or the standing role's
       * occurrence (`<roleKey>@<occurrence epoch ms>`). */
      runId: string;
    };

export interface KickAgentRunArgs {
  organizationId: string;
  projectId: string;
  taskId: string;
  agentId: string;
  harness: string;
  model: string;
  modelProvider?: string;
  startedBy: string;
  /** The API key the run was started with: its turns are the key's spend
   * too. An auto-retry and a delegated start carry their predecessor's. */
  apiKeyId?: string;
  trigger?: TaskAgentRunTrigger;
  /** Who put the agent to work when no person pressed Start: an automation
   * step or another agent's run (`delegated-start.ts`). An `automation` or
   * `delegated` kick names it; an auto-retry carries its predecessor's. */
  startedVia?: StartedVia;
  /** The start left the card where it stood (`moveToInProgress: false`):
   * the run's successful completion neither moves the card nor requests a
   * review. Only with `startedVia`; an auto-retry carries its
   * predecessor's. */
  inPlace?: boolean;
  /** Server-owned fixed review envelope, inherited by native retries only. */
  reviewBatchId?: string;
  /** What a native pass of an earlier run handed to the harness: the retry of
   * such a run starts on the harness, where the work now is, with the same
   * brief — a native pass would only repeat the hand-over. */
  handoff?: AgentRunHandoff;
  feedback?: string;
  /** Which text named the agent on a `mention` kick. A comment's body rides
   * as `feedback`; a description kick carries none, because the turn reads
   * the description as it stands when it starts (`buildKickPrompts`). */
  mentionSource?: MentionSource;
  /** Display stamp for `trigger: 'auto_retry'` kicks: the attempt of the
   * budget the retry spends, 1-based, or 0 for a free credential rotation
   * with none spent yet (`resolveAutoRetryBudget`). */
  autoRetryAttempt?: number;
  /** The turn may not start before this, epoch ms: the run is queued at
   * once, its start job waits (a subscription broker's cooldown). */
  startAfterMs?: number;
  /** The workspace the caller already chose and judged free for this run
   * (`sessionIdForAgentRun`): the automatic retry, whose busy probe looked
   * there, so the run lands where it looked. Absent, the kick chooses it
   * from the starter. */
  sessionId?: string;
  /** The wake generation an admitted start of the project's wake target
   * covers (`wakeGenerationForStart`, migration 0168): read from the
   * admission's own snapshot. Only the occurrence's slot-receipt run carries
   * it; an auto-retry never copies it. */
  wakeAdmittedSeq?: number;
}

/**
 * A start the organization's standard agent refused — switched off, or no
 * model the person may use. Final for that person until an admin acts, so a
 * best-effort start (a mention, a late steer, an automatic retry) stops
 * there instead of failing the gesture that carried it.
 */
export function isStandardAgentRefusal(error: unknown): error is TaskError {
  return (
    error instanceof TaskError && STANDARD_AGENT_REFUSAL_CODES.has(error.code)
  );
}

/** The kick's serving for this agent (`standardAgentServingForKick`), its
 * refusals answered as the task door's own errors. */
async function standardAgentServing(
  tx: TransactionSql,
  args: KickAgentRunArgs,
): Promise<{
  harness: string;
  model: string;
  modelProvider?: string;
  engine: AgentRunEngine;
}> {
  try {
    return await standardAgentServingForKick(tx, {
      organizationId: args.organizationId,
      agentId: args.agentId,
      startedBy: args.startedBy,
      harness: args.harness,
      model: args.model,
      ...(args.modelProvider !== undefined
        ? { modelProvider: args.modelProvider }
        : {}),
    });
  } catch (error) {
    if (
      error instanceof ProjectError &&
      STANDARD_AGENT_REFUSAL_CODES.has(error.code)
    ) {
      throw new TaskError(
        error.code,
        error.message,
        error.status === 403 ? 403 : 409,
        error.data,
      );
    }
    throw error;
  }
}

/**
 * The refusal of a start whose agent does not work the task's board: it is
 * neither an agent of the task's project nor one its own project's dispatch
 * puts to work there now (`dispatch-reach.ts`). An assignment can outlive
 * that reach — a dispatch stops serving a board it no longer reaches, and
 * its agents stay assigned there until someone reassigns the tasks — but no
 * start revives it. The check is made before the kick writes anything, so
 * the caller's transaction stays good to write.
 */
function agentOutOfReach(): TaskError {
  return new TaskError(
    'AGENT_NOT_ALLOWED_IN_PROJECT',
    'The agent works neither in this project nor for a dispatch that serves it now; assign an agent that does',
    409,
  );
}

/** Whether a kick refused its agent for the task's board
 * ({@link agentOutOfReach}). */
export function isAgentOutOfReach(error: unknown): boolean {
  return (
    error instanceof TaskError && error.code === 'AGENT_NOT_ALLOWED_IN_PROJECT'
  );
}

/** Whether a person's door started the run (`user:` / `api-key:` or a bare
 * user id), as opposed to a schedule or an unreadable value. */
function startedByPerson(startedBy: string): boolean {
  const starter = parseRunStarter(startedBy);
  return starter.kind === 'user' || starter.kind === 'api-key';
}

/**
 * Kick one run: insert the `queued` row and enqueue the turn job in the
 * SAME transaction. At most one live (queued|running) run per task — a
 * concurrent kick answers with the standing run instead of double-driving.
 */
export async function kickAgentRun(
  tx: TransactionSql,
  args: KickAgentRunArgs,
): Promise<{ runId: string; execId: string; reused: boolean }> {
  await lockTaskRunStart(tx, args.organizationId, args.taskId);
  const automations = await tx<{ id: string }[]>`
    SELECT id FROM app.automation_runs
    WHERE org_id = ${args.organizationId}
      AND (project_id = ${args.projectId} OR project_id IS NULL)
      AND status IN ('queued', 'running', 'waiting', 'quarantined')
      AND input -> 'task' ->> 'id' = ${args.taskId}
    LIMIT 1
  `;
  if (automations.length > 0) {
    throw new TaskError(
      'TASK_HAS_LIVE_RUN',
      'An automation holds this task; cancel it before starting an agent',
      409,
    );
  }
  const liveRun = async (): Promise<
    { id: string; execId: string } | undefined
  > => {
    const live = await tx<{ id: string; execId: string }[]>`
      SELECT id, exec_id AS "execId" FROM app.project_agent_runs
      WHERE task_id = ${args.taskId} AND status IN ('queued', 'running')
      LIMIT 1
    `;
    return live[0];
  };
  const standing = await liveRun();
  if (standing) {
    return { runId: standing.id, execId: standing.execId, reused: true };
  }
  // Every start of an agent passes here: it works its own project's board,
  // or one its project's dispatch serves now — never one it once served.
  if (
    !(await agentReachesProject(tx, {
      organizationId: args.organizationId,
      agentId: args.agentId,
      projectId: args.projectId,
    }))
  ) {
    throw agentOutOfReach();
  }
  await assertTaskAutomationEnabled(tx, args.organizationId);
  // The organization's standard agent runs what its policy says now, not
  // what its row said when the caller read it (`standard-agent.ts`); every
  // other agent runs what the caller read.
  const serving = await standardAgentServing(tx, args);
  // A run starts native only when the serving says so (the standard agent on
  // an automatic runtime), a person started it — the native engine acts for
  // a person, as a chat does — and nothing else put the agent to work: an
  // automation's or another agent's start, and the retry of a run that
  // already handed over, belong to the harness.
  const engine: AgentRunEngine =
    serving.engine === 'native' &&
    args.handoff === undefined &&
    args.startedVia === undefined &&
    startedByPerson(args.startedBy)
      ? 'native'
      : 'harness';
  // The workspace follows the starter: a project editor's run joins the
  // agent's standing session, a member's run works in its own
  // (`run-authority.ts`).
  const sessionId = args.sessionId ?? (await sessionIdForAgentRun(tx, args));
  const now = Date.now();
  const execId = randomUUID();
  // "At most one live run per task" is the schema's rule (migration 0080's
  // partial unique index over the live statuses), not this read's: the human
  // doors kick SERIALIZABLE but the auto-retry job and the steer-miss
  // fallback kick READ COMMITTED, so the probe above can miss a run another
  // transaction is minting. The insert defers to the index — a loser answers
  // with the winner's run, exactly as if the probe had seen it. The re-read
  // only serves READ COMMITTED callers: under a serializable door a
  // conflicting row invisible to the snapshot makes the ON CONFLICT raise
  // 40001 instead, which `transactSerializable` retries — that throw path is
  // by design, not a gap.
  const via = args.startedVia;
  const inPlace = via !== undefined && args.inPlace === true;
  const retryState = inPlace
    ? await readInPlaceRetryState(tx, args.organizationId, args.taskId)
    : undefined;
  const batch =
    args.reviewBatchId === undefined
      ? undefined
      : await readReviewBatch(
          tx,
          args.organizationId,
          args.projectId,
          args.reviewBatchId,
        );
  if (
    batch !== undefined &&
    (!inPlace ||
      batch.contextTaskId !== args.taskId ||
      batch.reviewerAgentId !== args.agentId ||
      via?.kind !== 'agent' ||
      via.agentId !== batch.managerAgentId ||
      via.runId !== batch.issuerRunId)
  )
    throw new TaskError(
      'TASK_REVIEW_FORBIDDEN',
      'The run does not match its native review envelope',
      403,
    );
  const rows = await tx<{ id: string }[]>`
    INSERT INTO app.project_agent_runs (
      org_id, project_id, task_id, agent_id, exec_id, session_id, status,
      harness, engine, handoff, model, model_provider, trigger, feedback, mention_source,
      auto_retry_attempt, started_by, started_at_ms, deadline_at_ms,
      updated_at_ms, started_via, started_via_run_id, started_via_node_id,
      started_via_automation, started_via_agent_id, in_place,
      in_place_retry_status, in_place_retry_activity_id, api_key_id,
      wake_admitted_seq, review_batch_id, agent_project_id
    ) VALUES (
      ${args.organizationId}, ${args.projectId}, ${args.taskId},
      ${args.agentId}, ${execId}, ${sessionId},
      'queued', ${serving.harness}, ${engine},
      ${args.handoff === undefined ? null : tx.json(toJson(args.handoff))},
      ${serving.model},
      ${serving.modelProvider ?? null}, ${args.trigger ?? 'manual'},
      ${batch === undefined ? (args.feedback ?? null) : reviewBatchFeedback(batch)}, ${args.mentionSource ?? null},
      ${args.autoRetryAttempt ?? null},
      ${args.startedBy}, ${now},
      ${now + TASK_AGENT_RUN_DEADLINE_MS}, ${now},
      ${via?.kind ?? null}, ${via?.runId ?? null},
      ${via?.kind === 'automation' ? via.nodeId : null},
      ${via?.kind === 'automation' ? via.automation : null},
      ${via?.kind === 'agent' ? via.agentId : null},
      ${inPlace}, ${retryState?.status ?? null},
      ${retryState?.activityId ?? null}, ${args.apiKeyId ?? null},
      ${args.wakeAdmittedSeq ?? null}::bigint, ${batch?.id ?? null},
      (SELECT project_id FROM app.project_agents
       WHERE id = ${args.agentId} AND org_id = ${args.organizationId})
    )
    ON CONFLICT (task_id) WHERE status IN ('queued', 'running') DO NOTHING
    RETURNING id
  `;
  const runId = rows[0]?.id;
  if (!runId) {
    const winner = await liveRun();
    if (!winner) throw new Error('agent run insert failed');
    return { runId: winner.id, execId: winner.execId, reused: true };
  }
  await addJobInTx(
    tx,
    agentRunJobName(engine),
    { organizationId: args.organizationId, runId, execId },
    args.startAfterMs !== undefined && args.startAfterMs > now
      ? { startAfter: new Date(args.startAfterMs) }
      : {},
  );
  // A new run answers whatever the last failure asked of its readers: their
  // unread "the run failed" rows stop ringing. An automatic retry never gets
  // here with one to withdraw — the notice is written only once no retry
  // follows.
  await withdrawAgentRunFailedNotices(tx, {
    organizationId: args.organizationId,
    taskId: args.taskId,
  });
  await emitTaskRunHint(tx, args);
  return { runId, execId, reused: false };
}

/** The provenance a run carries when an automation step or another agent
 * started it (or started the run it retries) — what an auto-retry copies,
 * so a retried run keeps its lane. `undefined` for a person's own kick. */
export async function startedViaOfRun(
  sql: Sql | TransactionSql,
  runId: string,
): Promise<StartedVia | undefined> {
  const rows = await sql<
    {
      kind: string | null;
      runId: string | null;
      nodeId: string | null;
      automation: string | null;
      agentId: string | null;
    }[]
  >`
    SELECT started_via AS kind, started_via_run_id AS "runId",
           started_via_node_id AS "nodeId",
           started_via_automation AS automation,
           started_via_agent_id AS "agentId"
    FROM app.project_agent_runs WHERE id = ${runId} LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined || row.runId === null) return undefined;
  if (
    row.kind === 'automation' &&
    row.nodeId !== null &&
    row.automation !== null
  ) {
    return {
      kind: 'automation',
      runId: row.runId,
      nodeId: row.nodeId,
      automation: row.automation,
    };
  }
  if (row.kind === 'agent' && row.agentId !== null) {
    return { kind: 'agent', runId: row.runId, agentId: row.agentId };
  }
  if (row.kind === 'dispatch') {
    return { kind: 'dispatch', runId: row.runId };
  }
  return undefined;
}

export async function getAgentRun(
  sql: Sql | TransactionSql,
  organizationId: string,
  runId: string,
): Promise<AgentRunRow | null> {
  const rows = await sql<AgentRunRow[]>`
    SELECT ${sql.unsafe(RUN_COLUMNS)} FROM app.project_agent_runs
    WHERE id = ${runId} AND org_id = ${organizationId}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * The connector task read's optional identity projection. Keep this query
 * narrower than {@link getAgentRun}: a workflow that asks whether one run is
 * current must not load its transcript, model, error, feedback or credential
 * fields merely to return the run/exec binding.
 */
export interface TaskAgentRunIdentity {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  agentId: string;
  status: string;
  execId: string;
  startedAt: number;
  launchedAt: number | null;
  settledAt: number | null;
}

export async function getTaskAgentRunIdentity(
  sql: Sql | TransactionSql,
  organizationId: string,
  runId: string,
): Promise<TaskAgentRunIdentity | null> {
  const rows = await sql<TaskAgentRunIdentity[]>`
    SELECT id, org_id AS "organizationId", project_id AS "projectId",
           task_id AS "taskId", agent_id AS "agentId", status,
           exec_id AS "execId",
           started_at_ms::float8 AS "startedAt",
           launched_at_ms::float8 AS "launchedAt",
           settled_at_ms::float8 AS "settledAt"
    FROM app.project_agent_runs
    WHERE id = ${runId} AND org_id = ${organizationId}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function listAgentRunsForTask(
  sql: Sql,
  organizationId: string,
  taskId: string,
  limit = 20,
): Promise<AgentRunRow[]> {
  return sql<AgentRunRow[]>`
    SELECT ${sql.unsafe(RUN_COLUMNS)} FROM app.project_agent_runs
    WHERE task_id = ${taskId} AND org_id = ${organizationId}
    ORDER BY started_at_ms DESC
    LIMIT ${Math.min(Math.max(limit, 1), 100)}
  `;
}

/**
 * The turn host's RUNNING flip — the launch, `launched_at` distinct from kick
 * time. Exec-FENCED and elected on `queued`: between the start's idempotency
 * gate and this flip lie the session ensure, the skill and input staging and
 * the key mint (a cold sandbox create alone may take minutes), and in that
 * window the queued-run recovery may rotate the run onto a fresh exec and
 * re-kick it, or a cancel may land. A start whose exec no longer owns the
 * run must NOT launch — a second spawn double-drives the run, and a spawn
 * under a superseded exec is reaped as an orphan by the next drive window.
 * The flip also stores the deadline the start works to
 * (`agentRunWorkDeadline`): a run that waited for a worker gets its full
 * working time from its launch, and the deadline never moves earlier.
 * Returns whether THIS exec's start won the launch.
 */
export async function launchAgentRun(
  sql: Sql,
  args: { runId: string; execId: string; deadlineAt?: number },
): Promise<boolean> {
  const now = Date.now();
  return sql.begin(async (tx) => {
    const rows = await tx<{ organizationId: string; taskId: string }[]>`
      UPDATE app.project_agent_runs SET
        status = 'running',
        launched_at_ms = coalesce(launched_at_ms, ${now}),
        deadline_at_ms = greatest(deadline_at_ms, ${args.deadlineAt ?? null}::bigint),
        updated_at_ms = ${now}
      WHERE id = ${args.runId} AND exec_id = ${args.execId}
        AND status = 'queued'
      RETURNING org_id AS "organizationId", task_id AS "taskId"
    `;
    const run = rows[0];
    if (run === undefined) return false;
    await emitTaskRunHint(tx, run);
    return true;
  });
}

/**
 * The turn host's mark that its harness retries a call the provider refused
 * because the model is at capacity: a run that probes its model's hold is
 * still being refused, and renews the probe's claim
 * ({@link renewModelCapacityProbeInTx}). Exec-fenced, and only while the run
 * is running: a superseded chain or a run that already ended renews nothing.
 * Returns whether the claim was renewed.
 */
export async function renewAgentRunCapacityProbe(
  sql: Sql,
  args: { runId: string; execId: string; retryDelayMs: number },
): Promise<boolean> {
  return sql.begin(async (tx) => {
    const rows = await tx<
      { organizationId: string; model: string; modelProvider: string | null }[]
    >`
      SELECT org_id AS "organizationId", model,
             model_provider AS "modelProvider"
      FROM app.project_agent_runs
      WHERE id = ${args.runId} AND exec_id = ${args.execId}
        AND status = 'running'
    `;
    const run = rows[0];
    if (run === undefined) return false;
    return renewModelCapacityProbeInTx(tx, {
      ...run,
      runId: args.runId,
      retryDelayMs: args.retryDelayMs,
    });
  });
}

/**
 * The turn host's SETTLE mark (the drive chain's success path). Exec-guarded
 * when the host passes its exec: a chain superseded by a restart-steer
 * rotation must not terminal-stamp the run its successor is working on. The
 * status guard IS the settle election, so the provenance entry rides the same
 * transaction — a raced double-settle that degrades to a no-op also writes no
 * second ledger row. Returns whether THIS call won the flip.
 */
export interface SettleAgentRunArgs {
  runId: string;
  resultText: string;
  resultMessageId?: string;
  execId?: string;
  /** The harness conversation id — the next kick's `--resume` handle. */
  agentSessionId?: string;
  sessionCreatedAt?: number;
}

export async function settleAgentRun(
  sql: Sql,
  args: SettleAgentRunArgs,
): Promise<boolean> {
  return sql.begin((tx) => settleAgentRunInTx(tx, args));
}

export async function settleAgentRunInTx(
  tx: TransactionSql,
  args: SettleAgentRunArgs,
): Promise<boolean> {
  const now = Date.now();
  const rows = await tx<
    {
      organizationId: string;
      taskId: string;
      model: string;
      modelProvider: string | null;
    }[]
  >`
      UPDATE app.project_agent_runs SET
        status = 'settled', result_text = ${args.resultText},
        result_message_id = ${args.resultMessageId ?? null},
        agent_session_id = coalesce(${args.agentSessionId ?? null}, agent_session_id),
        session_created_at_ms = coalesce(${args.sessionCreatedAt ?? null}::bigint, session_created_at_ms),
        settled_at_ms = ${now}, updated_at_ms = ${now}
      WHERE id = ${args.runId}
        AND status NOT IN ('settled', 'failed', 'cancelled')
        AND (${args.execId ?? null}::text IS NULL
             OR exec_id = ${args.execId ?? null})
      RETURNING org_id AS "organizationId", task_id AS "taskId",
                model, model_provider AS "modelProvider"
    `;
  const run = rows[0];
  if (run === undefined) return false;
  await recordRunTerminalInTx(tx, {
    runId: args.runId,
    organizationId: run.organizationId,
    finalStatus: 'settled',
    settledAt: now,
  });
  // A run that settled was answered by its model: a capacity hold on it is
  // over, and the runs parked on it start again.
  await clearModelCapacityHoldInTx(tx, {
    organizationId: run.organizationId,
    modelProvider: run.modelProvider,
    model: run.model,
    now,
  });
  await emitTaskRunHint(tx, {
    organizationId: run.organizationId,
    taskId: run.taskId,
  });
  return true;
}

/**
 * The turn host's FAILED mark (the drive chain's own failures: harness
 * error, harvest failure, start failure, empty turn, deadline cut inside the
 * chain). Same exec guard and same election as {@link settleAgentRun}; the
 * provenance entry rides the flip. Auto-retry hangs off the SAME once-only
 * claim: only the winning terminal flip arms `task.agent_retry`, so at most
 * one retry arm per failed run — the kick job re-derives the budget and
 * every guard; this is just the arm. Only a failure whose retry decision
 * the job holds (out of memory) asks the budget first, so one with no retry
 * left is not held. A failure no retry follows is final here, so the people
 * the run answers to are told in the same transaction
 * ({@link announceAgentRunFailed}); one a retry follows is announced by the
 * retry job, once its budget is spent. Returns whether THIS call won the
 * flip.
 */
export async function failAgentRunFromTurn(
  sql: Sql,
  args: {
    runId: string;
    error: string;
    execId?: string;
    agentSessionId?: string;
    sessionCreatedAt?: number;
    /** Producer-side classification (`TaskRunFailureCode`); absent = retryable
     * (the default posture). Stamped on the row: the retry budget and the kick
     * plan read it back (`freeCredentialRotations`). */
    failureCode?: string;
    apiErrorStatus?: number;
    /** No retry can start before this, epoch ms — every account of the
     * subscription broker was cooling down after a rate limit, or a
     * comment's restart found no room in the run's sandbox. The retry is
     * still kicked at once, so the card shows it queued; its start waits. */
    retryAtMs?: number;
    /** A `usage_limit` failure: when the limit resets, as the harness said
     * (absent when it did not). The sign-in that reached it — the device's
     * own, or the pasted token — is held in the same transaction
     * (`usage-limit-holds.ts`); the retry's claim waits on it, or starts on
     * another device's sign-in (TASK-R87). */
    usageLimit?: { resetsAtMs?: number };
  },
): Promise<boolean> {
  // Which sign-in reached its limit is read before the transaction: a
  // device's own is found where the hub placed the run's worker.
  const usageLimitHold =
    args.failureCode === 'usage_limit'
      ? await usageLimitTarget(sql, args.runId)
      : null;
  const now = Date.now();
  const error = args.error.slice(0, 2000);
  // Stamped on the failed row with the arm, so the run card knows a retry
  // is coming without asking the queue.
  const armRetry = isAutoRetryableFailure(args.failureCode);
  return sql.begin(async (tx) => {
    const flipped = await tx<
      {
        organizationId: string;
        taskId: string;
        agentId: string;
        autoRetryAttempt: number | null;
        model: string;
        modelProvider: string | null;
        engine: AgentRunEngine;
      }[]
    >`
      UPDATE app.project_agent_runs SET
        status = 'failed', error = ${error},
        failure_code = ${args.failureCode ?? null},
        auto_retry_armed_at_ms = ${armRetry ? now : null},
        api_error_status = ${args.apiErrorStatus ?? null},
        agent_session_id = coalesce(${args.agentSessionId ?? null}, agent_session_id),
        session_created_at_ms = coalesce(${args.sessionCreatedAt ?? null}::bigint, session_created_at_ms),
        settled_at_ms = ${now}, updated_at_ms = ${now}
      WHERE id = ${args.runId}
        AND status NOT IN ('settled', 'failed', 'cancelled')
        AND (${args.execId ?? null}::text IS NULL
             OR exec_id = ${args.execId ?? null})
      RETURNING org_id AS "organizationId", task_id AS "taskId",
                agent_id AS "agentId", auto_retry_attempt AS "autoRetryAttempt",
                model, model_provider AS "modelProvider", engine
    `;
    const run = flipped[0];
    if (run === undefined) return false;
    // A run its sandbox's memory limit ended has its retry decision held for
    // minutes (below), so its budget is asked here — the job's own walk, over
    // the history this flip just ended: a failure no retry follows is final
    // now, not when the hold runs out. Unarmed before the terminal record,
    // whose slot release reads the arm.
    let retrying = armRetry;
    if (
      retrying &&
      args.failureCode === 'resource_exhausted' &&
      !resolveAutoRetryBudget(await loadTaskRetryHistory(tx, run.taskId)).retry
    ) {
      retrying = false;
      await tx`
        UPDATE app.project_agent_runs SET auto_retry_armed_at_ms = NULL
        WHERE id = ${args.runId}
      `;
    }
    await recordRunTerminalInTx(tx, {
      runId: args.runId,
      organizationId: run.organizationId,
      finalStatus: 'failed',
      settledAt: now,
      error,
    });
    // The provider called the model at capacity: every run of the
    // organization on it waits now, this run's retry with them — its claim
    // parks it until the hold runs out (`model-capacity-holds.ts`). A model
    // at capacity for twelve hours is no longer waited for: the run ends.
    // Only a harness run's refusal holds the model: the native engine is
    // served through the organization's gateway, whose rate limits are its
    // own, and its runs claim no worker to wait at.
    if (args.failureCode === 'model_capacity' && run.engine === 'harness') {
      // Sampled after the terminal write won: a lock wait before it must not
      // eat into the hold.
      const hold = await recordModelCapacityRefusalInTx(tx, {
        organizationId: run.organizationId,
        modelProvider: run.modelProvider,
        model: run.model,
        runId: args.runId,
        now: Date.now(),
      });
      if (
        retrying &&
        Date.now() - hold.firstRefusedAtMs >= MODEL_CAPACITY_MAX_WAIT_MS
      ) {
        retrying = false;
        await tx`
          UPDATE app.project_agent_runs SET auto_retry_armed_at_ms = NULL
          WHERE id = ${args.runId}
        `;
      }
    }
    // A sign-in at its usage limit is held for every run on it until it
    // resets; this run's retry starts on another device's sign-in, or waits
    // for that (TASK-R87).
    if (usageLimitHold !== null && run.engine === 'harness') {
      await recordUsageLimitHold(tx, {
        organizationId: run.organizationId,
        credentialId: usageLimitHold.credentialId,
        deviceId: usageLimitHold.deviceId,
        ...(args.usageLimit?.resetsAtMs !== undefined
          ? { resetsAtMs: args.usageLimit.resetsAtMs }
          : {}),
        runId: args.runId,
      });
    }
    if (retrying) {
      // The broker's cooldown — or the sandbox's wait for room — stays inside
      // the stranded-queued-run sweep: the retry is queued at once and its
      // start job waits. A model at capacity needs no delay here: the retry's
      // claim parks it on the model's hold.
      const startAfterMs =
        args.failureCode !== 'model_capacity' &&
        args.failureCode !== 'usage_limit' &&
        args.retryAtMs !== undefined &&
        args.retryAtMs > now
          ? Math.min(args.retryAtMs, now + BROKER_RATE_LIMIT_COOLDOWN_MS)
          : undefined;
      // A run its sandbox's memory limit ended waits 2, 10, then 30
      // minutes — longer than the stranded-queued-run sweep lets a queued
      // run wait, so the retry DECISION is held instead: no queued run
      // exists meanwhile, the failed run shows its retry pending, and every
      // guard is re-derived when the wait ends.
      const decideAfter =
        args.failureCode === 'resource_exhausted'
          ? new Date(
              Date.now() + resourceExhaustedRetryDelayMs(run.autoRetryAttempt),
            )
          : undefined;
      const retry = {
        organizationId: run.organizationId,
        taskId: run.taskId,
        agentId: run.agentId,
        expectedRunId: args.runId,
        ...(startAfterMs !== undefined && { startAfterMs }),
      };
      await (decideAfter !== undefined
        ? addJobInTx(tx, 'task.agent_retry', retry, { startAfter: decideAfter })
        : addJobInTx(tx, 'task.agent_retry', retry));
    } else {
      await announceAgentRunFailed(tx, {
        organizationId: run.organizationId,
        runId: args.runId,
      });
    }
    await emitTaskRunHint(tx, run);
    return true;
  });
}

/**
 * Fail exactly once (the watchdog's deadline pass — the drive chain's own
 * failures go through {@link failAgentRunFromTurn}). The turn died
 * without reaching `releaseTurnKey`, so its gateway key is reclaimed here:
 * the winning flip IS the election, so the revoke fires once even when two
 * sweeps race. Scoped to THIS exec — another turn in the same worker (a
 * steered turn's successor) keeps its own key. Nothing retries a run failed
 * here, so it is announced in the same transaction.
 */
export async function failAgentRun(
  sql: Sql,
  args: {
    organizationId: string;
    runId: string;
    execId: string;
    error: string;
    /** Why the sweep failed it (`TaskRunFailureCode`), so the run reads as
     * what happened instead of as an unclassified failure. */
    failureCode?: string;
    apiErrorStatus?: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const failed = await sql.begin(async (tx) => {
    const rows = await tx<{ sessionId: string; taskId: string }[]>`
      UPDATE app.project_agent_runs SET
        status = 'failed', error = ${args.error.slice(0, 2000)},
        failure_code = ${args.failureCode ?? null},
        api_error_status = ${args.apiErrorStatus ?? null},
        settled_at_ms = ${now}, updated_at_ms = ${now}
      WHERE id = ${args.runId} AND org_id = ${args.organizationId}
        AND exec_id = ${args.execId} AND status IN ('queued', 'running')
      RETURNING session_id AS "sessionId", task_id AS "taskId"
    `;
    const run = rows[0];
    if (run === undefined) return null;
    // Inside the election's transaction: the provenance entry still reads
    // the turn's token row by key id, which the revoke below leaves in
    // place (it marks `revoked_at_ms`, it does not drop the id).
    await recordRunTerminalInTx(tx, {
      runId: args.runId,
      organizationId: args.organizationId,
      finalStatus: 'failed',
      settledAt: now,
      error: args.error.slice(0, 2000),
    });
    await announceAgentRunFailed(tx, {
      organizationId: args.organizationId,
      runId: args.runId,
    });
    await emitTaskRunHint(tx, {
      organizationId: args.organizationId,
      taskId: run.taskId,
    });
    return run.sessionId;
  });
  if (failed === null) return false;
  await revokeSessionGatewayKeys(sql, {
    organizationId: args.organizationId,
    sessionId: failed,
    execId: args.execId,
  }).catch((error: unknown) => {
    console.error(
      `[task-agent] gateway key reclaim for deadline-failed run ${args.runId} failed:`,
      error,
    );
  });
  return true;
}

export interface CancelAgentRunArgs {
  organizationId: string;
  runId: string;
  /** The task the caller was AUTHORIZED on. The cancel binds to it inside
   * the UPDATE predicate, so a run id lifted from another task (one the
   * caller may not even read) never matches — there is no unbound cancel
   * door: every lane that cancels a run holds its task. */
  taskId: string;
}

/**
 * The transactional body of {@link cancelAgentRun} — for callers already
 * inside a transaction (the task hard delete cancels the subtree's live runs
 * in the same tx that removes the rows, so the provenance entry lands before
 * the FK cascade takes the run row). The status guard is the settle
 * election, so the ledger entry rides the same transaction: a raced cancel
 * that degrades to a no-op also writes no second row.
 */
export async function cancelAgentRunInTx(
  tx: TransactionSql,
  args: CancelAgentRunArgs,
): Promise<boolean> {
  const now = Date.now();
  const rows = await tx<
    {
      id: string;
      execId: string;
      sessionId: string;
      agentId: string;
      harness: string;
      engine: AgentRunEngine;
      threadId: string | null;
      deadlineAt: number;
    }[]
  >`
    UPDATE app.project_agent_runs SET
      status = 'cancelled', settled_at_ms = ${now}, updated_at_ms = ${now}
    WHERE id = ${args.runId} AND org_id = ${args.organizationId}
      AND task_id = ${args.taskId}
      AND status IN ('queued', 'running')
    RETURNING id, exec_id AS "execId", session_id AS "sessionId",
              agent_id AS "agentId", harness, engine,
              thread_id AS "threadId", deadline_at_ms::float8 AS "deadlineAt"
  `;
  const run = rows[0];
  if (run === undefined) return false;
  await recordRunTerminalInTx(tx, {
    runId: args.runId,
    organizationId: args.organizationId,
    finalStatus: 'cancelled',
    settledAt: now,
  });
  if (run.engine === 'native') {
    // A native turn has no exec to reap: it is the turn itself, waiting on a
    // model or a tool in a job. Stop is the flag a chat reply's Stop sets on
    // its generation — the turn reads it at its next boundary and ends, and
    // its settle finds the run no longer live and posts nothing.
    if (run.threadId !== null) {
      await tx`
        UPDATE app.generations SET cancel_requested = true
        WHERE thread_id = ${run.threadId} AND org_id = ${args.organizationId}
      `;
    }
  } else {
    // The active drive may be draining a long window. Enqueue its existing
    // orphan cleanup immediately; it kills only this exec, preserving any
    // other turn in the run's worker. This survives process restarts.
    await addJobInTx(tx, 'task.agent_drive', {
      ...args,
      execId: run.execId,
      sessionId: run.sessionId,
      agentId: run.agentId,
      harness: run.harness,
      deadlineAt: run.deadlineAt,
    });
  }
  await emitTaskRunHint(tx, args);
  return true;
}

export async function cancelAgentRun(
  sql: Sql,
  args: CancelAgentRunArgs,
): Promise<boolean> {
  const cancelled = await sql.begin((tx) => cancelAgentRunInTx(tx, args));
  if (cancelled) {
    const run = await getAgentRun(sql, args.organizationId, args.runId);
    if (run !== null && run.engine === 'harness') {
      // Do not wait for the active drain or the cleanup job's worker slot.
      // The queued orphan cleanup also covers a request/process interruption.
      await sessionCancelExec(run.sessionId, run.execId).catch((error) => {
        console.warn('[task-agent] immediate cancel exec reap failed:', error);
      });
    }
  }
  return cancelled;
}

/**
 * Withdraw the task's agent run when it is waiting for a worker and has
 * never launched: cancelled like a Stop, so the task can pass to someone
 * else. A run that waits has not begun any work, so nothing of it is lost,
 * and a reassignment withdraws it without a Stop. The run row is locked
 * before it is judged: a wake that restarted it a moment ago leaves it
 * unparked, and a run that is working (or about to) is never withdrawn —
 * the caller still refuses then. True when a run was withdrawn.
 */
export async function withdrawWaitingAgentRunInTx(
  tx: TransactionSql,
  task: { id: string; organizationId: string },
): Promise<boolean> {
  const waiting = await tx<{ id: string }[]>`
    SELECT id FROM app.project_agent_runs
    WHERE task_id = ${task.id} AND org_id = ${task.organizationId}
      AND status = 'queued' AND waiting_for_capacity_at_ms IS NOT NULL
      AND launched_at_ms IS NULL
    FOR UPDATE
  `;
  const run = waiting[0];
  if (run === undefined) return false;
  return cancelAgentRunInTx(tx, {
    organizationId: task.organizationId,
    runId: run.id,
    taskId: task.id,
  });
}

/**
 * Claim ONE parked run — the next of one organization, or the next of every
 * organization but one — and re-enqueue its turn. Next is fair between
 * agents, then between projects, before it is first-come: the parked run of
 * the agent with the fewest runs working (running, or queued and not parked)
 * goes first, among those the one on the project with the fewest runs
 * working, and among those the oldest park. One agent handed thirty tasks at
 * once would otherwise park twenty-eight runs ahead of every other agent's
 * later start and take every worker that frees, one after another, and one
 * agent working several boards would do the same with one board's tasks. A spurious wake
 * (nobody parked) is a cheap no-op; a failed restart re-parks, re-arming
 * the claim. A parked run already past its deadline is NOT a candidate: it
 * belongs to the task-agent watchdog's deadline lane (failed as "waited for
 * capacity past its time limit"), and waking it would launch a turn the
 * drive's deadline cut stops on arrival — un-parking it first would also
 * hide it from that lane, which keys on `waiting_for_capacity_at_ms IS NOT
 * NULL`.
 */
async function wakeOldestParkedAgentRun(
  sql: Sql,
  scope: { organizationId: string } | { outsideOrganizationId: string },
): Promise<number> {
  const inside = 'organizationId' in scope;
  const organizationId = inside
    ? scope.organizationId
    : scope.outsideOrganizationId;
  return sql.begin(async (tx) => {
    const parked = await tx<ParkedRun[]>`
      SELECT r.id, r.org_id AS "organizationId", r.exec_id AS "execId",
             r.task_id AS "taskId", r.agent_id AS "agentId",
             r.session_id AS "sessionId"
      FROM app.project_agent_runs r
      WHERE CASE WHEN ${inside} THEN r.org_id = ${organizationId}
              ELSE r.org_id <> ${organizationId} END
        AND r.status = 'queued'
        AND r.waiting_for_capacity_at_ms IS NOT NULL
        AND r.deadline_at_ms > ${Date.now()}
        AND NOT ${tx.unsafe(PARKED_ON_HELD_MODEL_SQL)}
      ORDER BY (
          SELECT count(*) FROM app.project_agent_runs working
          WHERE working.org_id = r.org_id AND working.agent_id = r.agent_id
            AND working.engine = 'harness'
            AND (working.status = 'running'
              OR (working.status = 'queued'
                AND working.waiting_for_capacity_at_ms IS NULL))
        ),
        (
          SELECT count(*) FROM app.project_agent_runs working
          WHERE working.org_id = r.org_id
            AND working.project_id = r.project_id
            AND working.engine = 'harness'
            AND (working.status = 'running'
              OR (working.status = 'queued'
                AND working.waiting_for_capacity_at_ms IS NULL))
        ),
        r.waiting_for_capacity_at_ms
      LIMIT 1
      FOR UPDATE OF r SKIP LOCKED
    `;
    const run = parked[0];
    if (!run) return 0;
    await restartParkedRun(tx, run);
    return 1;
  });
}

interface ParkedRun {
  id: string;
  organizationId: string;
  execId: string;
  taskId: string;
  agentId: string;
  sessionId: string;
}

/** Un-park the run a wake chose and re-enqueue its turn, in the wake's
 * transaction. The run holds no worker until its claim: it names its
 * family's first worker and carries no claim stamp, as a park leaves it.
 * A run an image that never clears the stamp parked may still carry one,
 * on a worker another run has claimed since; restarted with it, the row
 * would collide with that run's claim (`project_agent_runs_one_per_worker`)
 * and fail the wake. The run keeps the reason it waited for until its
 * claim clears it: that keeps its place in line, so a start that has not
 * waited leaves it the room the wake chose it for (`agent-workers.ts`,
 * `workerRoom`). No read shows the kept reason
 * ({@link parkedWaitingReasonSql}). */
async function restartParkedRun(
  tx: TransactionSql,
  run: ParkedRun,
): Promise<void> {
  await tx`
    UPDATE app.project_agent_runs SET
      waiting_for_capacity_at_ms = NULL,
      session_id = ${workerFamilyBase(run.agentId, run.sessionId)},
      session_claimed_at_ms = NULL,
      updated_at_ms = ${Date.now()}
    WHERE id = ${run.id}
  `;
  await addJobInTx(tx, 'task.agent_turn', {
    organizationId: run.organizationId,
    runId: run.id,
    execId: run.execId,
  });
  await emitTaskRunHint(tx, {
    organizationId: run.organizationId,
    taskId: run.taskId,
  });
}

/** Wake ONE run parked because the sandbox host refused its start, when
 * the spawner said its place in line comes up (`task.agent_park_wake`).
 * Claims the run only while it is still parked under that exec and inside
 * its deadline: a wake delivered twice, or after a release edge or the
 * watchdog already woke it, does nothing. */
export async function wakeParkedAgentRun(
  sql: Sql,
  args: { organizationId: string; runId: string; execId: string },
): Promise<number> {
  return sql.begin(async (tx) => {
    const parked = await tx<ParkedRun[]>`
      SELECT id, org_id AS "organizationId", exec_id AS "execId",
             task_id AS "taskId", agent_id AS "agentId",
             session_id AS "sessionId"
      FROM app.project_agent_runs
      WHERE id = ${args.runId} AND org_id = ${args.organizationId}
        AND exec_id = ${args.execId}
        AND status = 'queued'
        AND waiting_for_capacity_at_ms IS NOT NULL
        AND deadline_at_ms > ${Date.now()}
      FOR UPDATE SKIP LOCKED
    `;
    const run = parked[0];
    if (!run) return 0;
    await restartParkedRun(tx, run);
    return 1;
  });
}

/** Wake the agent's OLDEST parked run of the ended turn's workspace family,
 * when that turn ended and its worker stayed up (pinned, or still held):
 * that worker is free for the family's next run without a slot of its own,
 * and the ended exec gave back one of its runtime's live-exec places — the
 * room a run whose exec was refused for want of one (`EXEC_LIMIT`) waits
 * for. A park gives its worker back and names its family's first worker
 * again, so a parked run is found by its agent and family, not by the
 * worker it last held; a run of another family (a member's, or the
 * agent's own for a member's worker) could not work in the freed worker
 * and is left parked. The family is told by the session naming's own
 * inverse ({@link workerFamilyBase}), never by a copy of it in SQL: the
 * agent's parked runs are read oldest first, and the first of the family
 * still parked when its row is locked is restarted. One claim,
 * single-winner like every wake: a run that still finds no room parks
 * again, and the watchdog's sweep stays the backstop. */
export async function wakeAgentParkedAgentRun(
  sql: Sql,
  args: { organizationId: string; agentId: string; sessionId: string },
): Promise<number> {
  const family = workerFamilyBase(args.agentId, args.sessionId);
  const now = Date.now();
  const candidates = await sql<{ id: string; sessionId: string }[]>`
    SELECT r.id, r.session_id AS "sessionId"
    FROM app.project_agent_runs r
    WHERE r.org_id = ${args.organizationId}
      AND r.agent_id = ${args.agentId}
      AND r.status = 'queued'
      AND r.waiting_for_capacity_at_ms IS NOT NULL
      AND r.deadline_at_ms > ${now}
      AND NOT ${sql.unsafe(PARKED_ON_HELD_MODEL_SQL)}
    ORDER BY r.waiting_for_capacity_at_ms
  `;
  for (const candidate of candidates) {
    if (workerFamilyBase(args.agentId, candidate.sessionId) !== family) {
      continue;
    }
    const woken = await sql.begin(async (tx) => {
      const parked = await tx<ParkedRun[]>`
        SELECT id, org_id AS "organizationId", exec_id AS "execId",
               task_id AS "taskId", agent_id AS "agentId",
               session_id AS "sessionId"
        FROM app.project_agent_runs
        WHERE id = ${candidate.id} AND org_id = ${args.organizationId}
          AND status = 'queued'
          AND waiting_for_capacity_at_ms IS NOT NULL
          AND deadline_at_ms > ${Date.now()}
        FOR UPDATE SKIP LOCKED
      `;
      const run = parked[0];
      if (!run) return 0;
      await restartParkedRun(tx, run);
      return 1;
    });
    if (woken === 1) return 1;
  }
  return 0;
}

/** Claim one organization's next parked run and re-enqueue its turn — the
 * watchdog's per-organization wake (see {@link wakeOldestParkedAgentRun}). */
export async function wakeOrganizationParkedAgentRun(
  sql: Sql,
  organizationId: string,
): Promise<number> {
  return wakeOldestParkedAgentRun(sql, { organizationId });
}

/**
 * The release-edge wake: room freed by one organization's session goes to
 * that organization's next parked run, and to the next parked run of every
 * other organization ({@link wakeOldestParkedAgentRun} says which is next). The organization's own budget is what its
 * release freed; the sandbox host is shared, so the same release can free
 * host room a run of another organization waits for — and an organization
 * that runs nothing of its own has no release edge that would ever wake
 * it. Each wake claims at most one run, so one release starts at most two
 * turns, and one that still finds no room parks again at the back.
 * Best-effort per wake: the cross-organization claim runs even when the
 * organization's own failed.
 */
export async function wakeParkedAgentRuns(
  sql: Sql,
  organizationId: string,
): Promise<number> {
  let woken = 0;
  let failure: unknown;
  for (const scope of [
    { organizationId },
    { outsideOrganizationId: organizationId },
  ]) {
    try {
      woken += await wakeOldestParkedAgentRun(sql, scope);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
  return woken;
}

/** The organizations a watchdog tick wakes parked runs of, at most. */
const PARKED_ORGANIZATIONS_PER_TICK = 500;

/**
 * The watchdog's parked-run work list: every organization with a run
 * parked for capacity that is still inside its deadline, the one whose
 * park is oldest first. Organizations, not rows: one organization's
 * backlog of parked runs must not crowd every other organization off a
 * page of the oldest rows. The cap bounds a tick's work; the order rotates,
 * since a woken run that still finds no room parks again with a fresh
 * stamp, moving an organization whose parked runs were all tried to the
 * back.
 */
export async function listParkedAgentRunOrganizations(
  sql: Sql,
  limit = PARKED_ORGANIZATIONS_PER_TICK,
): Promise<Array<{ organizationId: string }>> {
  return sql<{ organizationId: string }[]>`
    SELECT r.org_id AS "organizationId"
    FROM app.project_agent_runs r
    WHERE r.status = 'queued' AND r.waiting_for_capacity_at_ms IS NOT NULL
      AND r.deadline_at_ms > ${Date.now()}
      AND NOT ${sql.unsafe(PARKED_ON_HELD_MODEL_SQL)}
    GROUP BY r.org_id
    ORDER BY min(r.waiting_for_capacity_at_ms), r.org_id
    LIMIT ${limit}
  `;
}

export async function listOverdueAgentRuns(
  sql: Sql,
  limit = 50,
): Promise<AgentRunRow[]> {
  return sql<AgentRunRow[]>`
    SELECT ${sql.unsafe(RUN_COLUMNS)} FROM app.project_agent_runs
    WHERE status IN ('queued', 'running')
      AND deadline_at_ms < ${Date.now()}
      AND waiting_for_capacity_at_ms IS NULL
    ORDER BY deadline_at_ms
    LIMIT ${limit}
  `;
}

// ---------------------------------------------------------------------------
// Detail-sheet reads (the run card + the live sandbox transcript)
// ---------------------------------------------------------------------------

/** The 0.4 run-card wire: the task's NEWEST run with its agent's name. */
export interface TaskAgentRunCard {
  _id: string;
  status: string;
  agentId: string;
  agentName?: string;
  /** The runtime the run executes on, or hands over to. */
  harness: string;
  /** Which engine drives the run now: the card names the harness only for
   * one the harness drives. */
  engine: AgentRunEngine;
  model: string;
  error?: string;
  /** The producer's classification of a failed run — what the card words
   * its reason by (`lib/shared/task-run-failure.ts`); `error` stays the raw
   * detail. */
  failureCode?: string;
  /** A failed run the platform is about to retry by itself: the card says
   * "Failed" for the moment it takes the retry to queue, and nothing should
   * tell the reader to act on a failure that is not final. */
  retryPending?: boolean;
  resultText?: string;
  waitingForCapacity?: boolean;
  /** Why the run waits, while it is parked and a reason was kept. */
  waitingReason?: AgentRunWaitingReason;
  /** The worker it works in, while it holds one ({@link agentRunWorkerNumber}). */
  worker?: number;
  trigger?: string;
  autoRetryAttempt?: number;
  autoRetryMax: number;
  /** The run's starter — a bare user id for every project-agent run. */
  startedBy: string;
  startedAt: number;
  settledAt?: number;
}

export async function getLatestAgentRunCardForTask(
  sql: Sql,
  organizationId: string,
  taskId: string,
): Promise<TaskAgentRunCard | null> {
  const rows = await sql<
    {
      id: string;
      status: string;
      agentId: string;
      agentName: string | null;
      harness: string;
      engine: AgentRunEngine;
      model: string;
      error: string | null;
      failureCode: string | null;
      resultText: string | null;
      waitingForCapacityAt: number | null;
      waitingReason: string | null;
      sessionId: string;
      sessionClaimedAt: number | null;
      trigger: string | null;
      autoRetryAttempt: number | null;
      startedBy: string;
      startedAt: number;
      settledAt: number | null;
    }[]
  >`
    SELECT r.id, r.status, r.agent_id AS "agentId", a.name AS "agentName",
           r.harness, r.engine, r.model, r.error,
           r.failure_code AS "failureCode", r.result_text AS "resultText",
           r.waiting_for_capacity_at_ms::float8 AS "waitingForCapacityAt",
           ${sql.unsafe(parkedWaitingReasonSql('r'))} AS "waitingReason",
           r.session_id AS "sessionId",
           r.session_claimed_at_ms::float8 AS "sessionClaimedAt",
           r.trigger, r.auto_retry_attempt AS "autoRetryAttempt",
           r.started_by AS "startedBy",
           r.started_at_ms::float8 AS "startedAt",
           r.settled_at_ms::float8 AS "settledAt"
    FROM app.project_agent_runs r
    LEFT JOIN app.project_agents a ON a.id = r.agent_id
    WHERE r.org_id = ${organizationId} AND r.task_id = ${taskId}
    ORDER BY r.started_at_ms DESC
    LIMIT 1
  `;
  const run = rows[0];
  if (!run) return null;
  const retryPending =
    run.status === 'failed' && run.agentName !== null
      ? await failedRunRetryPending(sql, taskId, run.id)
      : false;
  const worker = agentRunWorkerNumber(run);
  return {
    _id: run.id,
    status: run.status,
    agentId: run.agentId,
    ...(run.agentName !== null ? { agentName: run.agentName } : {}),
    harness: run.harness,
    engine: run.engine,
    model: run.model,
    ...(run.error !== null ? { error: run.error } : {}),
    ...(run.failureCode !== null ? { failureCode: run.failureCode } : {}),
    ...(retryPending ? { retryPending: true } : {}),
    ...(run.resultText !== null ? { resultText: run.resultText } : {}),
    ...(run.waitingForCapacityAt !== null ? { waitingForCapacity: true } : {}),
    ...(isAgentRunWaitingReason(run.waitingReason)
      ? { waitingReason: run.waitingReason }
      : {}),
    ...(worker !== undefined ? { worker } : {}),
    ...(run.trigger !== null ? { trigger: run.trigger } : {}),
    ...(run.autoRetryAttempt !== null
      ? { autoRetryAttempt: run.autoRetryAttempt }
      : {}),
    autoRetryMax: AUTO_RETRY_MAX_ATTEMPTS,
    // Who the run answers to — the person who may stop and steer it even
    // once the task is no longer theirs.
    startedBy: run.startedBy,
    startedAt: run.startedAt,
    ...(run.settledAt !== null ? { settledAt: run.settledAt } : {}),
  };
}

/**
 * Whether the task's newest run, which failed, is one the retry job will
 * start again: its retry was armed when it failed, it is still the newest
 * run, the job has not retired it, and the budget has room — the job's own
 * walk (`resolveAutoRetryBudget` over `loadTaskRetryHistory`). Every final
 * refusal the job makes retires the run. Legacy in-place kicks have no
 * captured decision: old writers may still fail them during a rolling
 * deployment, but the new worker cannot safely retry them.
 */
export async function failedRunRetryPending(
  sql: Sql | TransactionSql,
  taskId: string,
  runId: string,
): Promise<boolean> {
  const history = await loadTaskRetryHistory(sql, taskId);
  const newest = history[0];
  if (newest === undefined || newest.id !== runId) return false;
  if (newest.autoRetryArmedAt === undefined) return false;
  if (newest.autoRetryRefusedAt !== undefined) return false;
  if (
    newest.inPlace &&
    (newest.inPlaceRetryStatus === undefined ||
      newest.inPlaceRetryActivityId === undefined)
  ) {
    return false;
  }
  return resolveAutoRetryBudget(history).retry;
}

/** How much of a run's `feedback` an agent reading the task sees — enough
 * for the ids a manager's restart message opens with. */
export const AGENT_RUN_FEEDBACK_EXCERPT_CHARS = 500;

/**
 * One run as an agent reading its task sees it (`task_get`): identity,
 * status and timing, the start's message as an excerpt — never the
 * transcript, the error text, the result or the run's workspace handles
 * (exec, session, model).
 */
export interface TaskAgentRunSummary {
  id: string;
  /** Creation order, tie-free — the walk's position (`seq`). */
  seq: number;
  agentId: string;
  status: string;
  trigger: string | null;
  startedAt: number;
  launchedAt: number | null;
  settledAt: number | null;
  waitingForCapacity: boolean;
  /** Why the run waits, while it is parked; null otherwise, and on a park
   * that kept no reason. */
  waitingReason: AgentRunWaitingReason | null;
  failureCode: string | null;
  /** The same pending native retry the task card reads. A finished run is
   * not idle work while its automatic retry is still armed. False is an
   * observed fact, not permission to restart or a provider reset time. */
  retryPending: boolean;
  feedback: string | null;
  feedbackTruncated: boolean;
}

/**
 * A task's runs, newest first on `seq` (the creation order the kick plan and
 * the retry budget walk, which never ties on a same-millisecond clock), from
 * before `beforeSeq` when a previous page ended there. The one live run a
 * task can have (migration 0080) is always the newest: a run is inserted
 * only while none is live.
 */
export async function listTaskAgentRunSummaries(
  sql: Sql,
  args: {
    organizationId: string;
    taskId: string;
    limit: number;
    beforeSeq?: number;
    /** Exact requested run, still bound to this organization and task. */
    runId?: string;
  },
): Promise<TaskAgentRunSummary[]> {
  const rows = await sql<
    (Omit<TaskAgentRunSummary, 'retryPending'> & { agentExists: boolean })[]
  >`
    SELECT id, seq::float8 AS seq, agent_id AS "agentId", status, trigger,
           started_at_ms::float8 AS "startedAt",
           launched_at_ms::float8 AS "launchedAt",
           settled_at_ms::float8 AS "settledAt",
           ${sql.unsafe(parkedRunSql())} AS "waitingForCapacity",
           ${sql.unsafe(parkedWaitingReasonSql())} AS "waitingReason",
           failure_code AS "failureCode",
           EXISTS (
             SELECT 1 FROM app.project_agents a
             WHERE a.id = project_agent_runs.agent_id
               AND a.org_id = project_agent_runs.org_id
           ) AS "agentExists",
           left(feedback, ${AGENT_RUN_FEEDBACK_EXCERPT_CHARS}) AS feedback,
           coalesce(char_length(feedback) > ${AGENT_RUN_FEEDBACK_EXCERPT_CHARS},
                    false) AS "feedbackTruncated"
    FROM app.project_agent_runs
    WHERE org_id = ${args.organizationId} AND task_id = ${args.taskId}
      AND (${args.runId ?? null}::text IS NULL OR id = ${args.runId ?? null})
      AND (${args.beforeSeq ?? null}::bigint IS NULL
           OR seq < ${args.beforeSeq ?? null}::bigint)
    ORDER BY seq DESC
    LIMIT ${Math.min(Math.max(Math.floor(args.limit), 1), 100)}
  `;
  const newest = rows[0];
  // One history read at most. The shared helper also verifies the global
  // newest run, so a page of older failures cannot claim a pending retry.
  // Like the task card, an agent that no longer exists cannot be retried.
  const retryPending =
    newest?.status === 'failed' && newest.agentExists
      ? await failedRunRetryPending(sql, args.taskId, newest.id)
      : false;
  // A start's message reads each mention with the CURRENT name of whoever it
  // names, and an excerpt never ends in half of one.
  const names = await currentMentionNames(
    sql,
    args.organizationId,
    rows.flatMap((run) => (run.feedback === null ? [] : [run.feedback])),
  );
  return rows.map(({ agentExists: _agentExists, ...run }, index) => {
    if (run.feedback !== null) {
      const excerpt = run.feedbackTruncated
        ? dropPartialTaskMention(run.feedback)
        : run.feedback;
      run.feedback = relabelTaskMentions(excerpt, names);
    }
    return Object.assign(run, { retryPending: index === 0 && retryPending });
  });
}

/** The 0.4 sandbox-op wire for one run's live transcript. */
export interface TaskAgentRunSandboxOp {
  execId: string;
  status: string;
  progressText?: string;
  liveTimeline?: unknown;
  modelRef?: string;
  visionModelRef?: string;
  startedAt: number;
  finishedAt?: number;
  lastEventAt?: number;
}

/**
 * What a task's agent run is DOING inside the sandbox: the run's own op row
 * (its exec, plus `-`-suffixed derived incarnations) in the run's worker —
 * never another run's op. Fail-closed null.
 */
export async function getAgentRunSandboxOp(
  sql: Sql,
  organizationId: string,
  runId: string,
): Promise<{ projectId: string; op: TaskAgentRunSandboxOp | null } | null> {
  const runs = await sql<
    { projectId: string; sessionId: string; execId: string }[]
  >`
    SELECT project_id AS "projectId", session_id AS "sessionId",
           exec_id AS "execId"
    FROM app.project_agent_runs
    WHERE id = ${runId} AND org_id = ${organizationId}
    LIMIT 1
  `;
  const run = runs[0];
  if (!run) return null;
  const ops = await sql<
    {
      execId: string;
      status: string;
      progressText: string | null;
      liveTimeline: unknown;
      modelRef: string | null;
      visionModelRef: string | null;
      startedAt: number;
      finishedAt: number | null;
      lastEventAt: number | null;
    }[]
  >`
    SELECT exec_id AS "execId", status, progress_text AS "progressText",
           live_timeline AS "liveTimeline", model_ref AS "modelRef",
           vision_model_ref AS "visionModelRef",
           started_at_ms::float8 AS "startedAt",
           finished_at_ms::float8 AS "finishedAt",
           last_event_at_ms::float8 AS "lastEventAt"
    FROM app.sandbox_session_ops
    WHERE org_id = ${organizationId} AND session_id = ${run.sessionId}
      AND kind = ${TASK_AGENT_OP_KIND}
      AND (exec_id = ${run.execId} OR exec_id LIKE ${`${run.execId}-%`})
    ORDER BY started_at_ms DESC
    LIMIT 1
  `;
  const op = ops[0];
  if (!op) return { projectId: run.projectId, op: null };
  return {
    projectId: run.projectId,
    op: {
      execId: op.execId,
      status: op.status,
      ...(op.progressText !== null ? { progressText: op.progressText } : {}),
      ...(op.liveTimeline !== null && op.liveTimeline !== undefined
        ? { liveTimeline: op.liveTimeline }
        : {}),
      ...(op.modelRef !== null ? { modelRef: op.modelRef } : {}),
      ...(op.visionModelRef !== null
        ? { visionModelRef: op.visionModelRef }
        : {}),
      startedAt: op.startedAt,
      ...(op.finishedAt !== null ? { finishedAt: op.finishedAt } : {}),
      ...(op.lastEventAt !== null ? { lastEventAt: op.lastEventAt } : {}),
    },
  };
}
