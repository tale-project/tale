import type {
  TaskAgentRepairReceipt,
  TaskAgentResumeFrom,
} from '@tale/shared/schemas/task-review';
import type {
  TaskReviewBatchStart,
  TaskReviewBatchResult,
} from '@tale/shared/schemas/task-review-batch';
import type { Sql, TransactionSql } from 'postgres';

import type { AgentRunWaitingReason } from '../../../lib/shared/agent-run-waiting.ts';
import { parseRunStarter } from '../../../lib/shared/run-starter.ts';
import { SANDBOX_SESSION_LIVE_STATUSES } from '../../core/sandbox/session_constants.ts';
import {
  freeCapacityWaits,
  freeCooldownWaits,
  freeCredentialRotations,
  type AutoRetryRunFacts,
} from '../../core/tasks/task_auto_retry.ts';
import { loadProjectOrThrow } from '../projects/service.ts';
import {
  kickAgentRun,
  withdrawWaitingAgentRunInTx,
  type StartedVia,
} from './agent-runs.ts';
import { predictWorkerWait } from './agent-workers.ts';
import { openTaskBlockerIds } from './dependencies.ts';
import { readDispatchStartFence } from './dispatch-gates.ts';
import { TaskError } from './errors.ts';
import { recordQuestionAnswer } from './review-answers.ts';
import { admitReviewBatch } from './review-batch-admission.ts';
import { projectReviewBatch, replayReviewBatch } from './review-batch-store.ts';
import {
  prepareRepair,
  readRepairDecision,
  replayRepair,
  repairFeedback,
  recordRepairAdmission,
  staleRepair,
  type RepairDecision,
  type StaleRepair,
} from './review-repair.ts';
import {
  isTaskRunConfined,
  runStarterMayEditProject,
} from './run-authority.ts';
import {
  assertTaskAutomationEnabled,
  lockTaskRunStart,
  lockAgentForStart,
} from './run-start.ts';
export { type LockedAgent } from './run-start.ts';
import {
  agentAssignTaskToAgentTrusted,
  agentHandTaskToInProgressTrusted,
  loadTaskOrThrow,
  recordActivity,
  TERMINAL_STATUSES,
  type TaskRow,
} from './service.ts';

/**
 * A project agent put to work by something other than a person's own Start:
 * an automation's `task.start_agent` step (a schedule's occurrence, or a run
 * a person started), another project agent's run through the granted
 * `task_start_agent` tool, or the project's dispatch (`dispatch-pass.ts`).
 * One admission for every door, over the same kick a person's Start uses
 * (`kickAgentRun`), so the run is an ordinary run of the agent with its
 * provenance on the row (migrations 0139, 0206).
 *
 * Who it answers to. The started run inherits the door the requesting run
 * answers to — `startedBy`: the person who started it (a bare id), or the
 * schedule that began the chain (`trigger:<id>`). That starter must be able
 * to act in the task's project with the agent's full equipment NOW
 * (`runStarterMayEditProject`: an Editor or higher with the project's
 * audience, or an enabled schedule of an automation bound to the project),
 * and it is judged again at every start, so a lost role, a paused or
 * removed schedule or an unbound automation stops the next start. Nobody
 * is impersonated: a schedule's chain names no person and books under the
 * automation subject, and the run and the timeline name the automation or
 * the agent that asked.
 *
 * What it refuses (throws): a task outside the requester's project (opaque,
 * like a missing one), an archived task or project, a starter that may no
 * longer act there, task automation switched off, no agent to start, an
 * agent that belongs to another project, an automation holding the task,
 * a second hop — an agent another agent started may not put further
 * agents to work (a retried one neither) — and a task on a board the
 * started agent's dispatch serves that the source does not take: its label
 * filter does not select it, or it waits in a ready-work column (Backlog,
 * To do) the source takes no work from. The agent reaches that board only
 * for the work its dispatch takes from it.
 *
 * What it answers instead of starting (never throws, so the requester can
 * go on with other work and the answer is recorded as it is):
 *
 * - `already_running` — the task's live run carries the work (one live run
 *   per task, 0080): a schedule's occurrence that finds its role still
 *   working is coalesced, not queued behind it;
 * - `in_review` / `closed` — an in-place start (`moveToInProgress: false`)
 *   under a card that waits for its reviewer, or one already Done or
 *   Cancelled: the card would go on presenting the previous work for
 *   judgment (or as finished) while new work runs under it, and the pending
 *   review would refer to superseded work. Nothing is assigned or started;
 *   the default start moves the card and withdraws the review instead;
 * - `stale_question` — a resumption (`resumeFrom`) whose question is no
 *   longer the task's open question: the task was decided (Done, Cancelled, a
 *   move), a newer run or review exists, the assignee changed (another
 *   agent, a person, nobody), or the task is being worked. Checked under the
 *   task's row lock before anything is assigned, withdrawn, moved or
 *   started, so a decision made between the requester's read and
 *   this start is never undone;
 * - `stale_repair` — a tagged settled-review repair no longer matches the
 *   rejected native decision, latest source, assignee or untouched task
 *   history. Its durable admission receipt admits at most one repair and
 *   can be replayed by a later authorized live run of the same manager;
 * - `self_start` — an agent asked to start itself on another task: a run
 *   works its own task, and a manager hands other tasks to other agents;
 * - `blocked` — a task this one depends on is still open;
 * - `held` — a gate of the started agent's own project's dispatch governs
 *   the task and holds now (`dispatch-gates.ts`, {@link readDispatchStartFence}):
 *   the start honours the gates the dispatch's own pass honours, so a
 *   freeze or a live configuration lock holds an agent's or an
 *   automation's start as it holds the pass — a manager's review batch is
 *   held before it is admitted, and the automatic retry of such a start is
 *   held the same way (`jobs/task-list.ts`, `task.agent_retry`). The
 *   dispatch's own starts were judged by its pass, and a person's Start is
 *   never held;
 * - `paused` — the per-task circuit breaker ({@link admitAutomatedStart}):
 *   at most {@link AUTOMATED_STARTS_PER_TASK_PER_HOUR} starts by
 *   automations and agents per task in any rolling hour, every automatic
 *   retry included — the retries of a run a person started too (a broker
 *   cooldown after its own 429, the first two consecutive broker credential
 *   rotations, a model at capacity and a comment's restart that found no
 *   room in its sandbox spend no second start), so two
 *   agents (or an agent and a schedule) cannot restart one task in a loop, and
 *   failing retries cannot stretch the budget. The refusal
 *   lands on the task's timeline (`agent_run.refused`, `task_circuit_breaker`); a person's own Start is
 *   never counted or refused by it.
 *
 * An agent busy on other tasks is started all the same: each of its runs
 * works in a worker of its own, and a run no worker can take yet waits for
 * one and starts by itself (`agent-workers.ts`). The started answer says so
 * (`waiting`, {@link withStartWait}), so the requester knows the agent it
 * chose is not working yet.
 *
 * The slot receipt: an automation step starts a task at most once per
 * automation run (the 0139 unique index) — a step the engine delivers again
 * finds the run the first delivery started and answers it (`replayed`).
 *
 * The card: `moveToInProgress` (the default) moves it to In progress, as
 * Start agent does, withdrawing a pending review (never approving one), and
 * the completion parks it at In review for its reviewer. `false` leaves it where
 * it is — a standing task that reports on every occurrence — and the run
 * records that intent (`in_place`, 0139), so its successful completion
 * neither moves the card nor asks for a review, whatever column the card is
 * in by then; its auto-retries carry it. It starts only under open work
 * (Backlog, To do, In progress): see `in_review` / `closed` above.
 */

/** Why a run a schedule began failed without launching: the schedule was
 * paused, removed or unbound between the kick and the turn's start. */
export const SCHEDULE_REVOKED_BEFORE_LAUNCH =
  'The schedule that started this run was paused or removed, or its automation is no longer bound to the project, before the run launched — nothing ran.';

/** Why a run the project's dispatch started failed without launching: the
 * dispatch was switched off, or the project archived, before its start. */
export const DISPATCH_REVOKED_BEFORE_LAUNCH =
  "The project's dispatch that started this run was switched off, or the project archived, before the run launched — nothing ran.";

/** Starts by automations and agents one task takes in any rolling hour —
 * every automatic retry included, a person's run's too, except the free
 * cooldown wait after the run's own 429, the first two consecutive
 * credential rotations, a run the provider refused because its model is at
 * capacity and a run whose restart for a comment found no room in its
 * sandbox — before the circuit breaker refuses the next. */
export const AUTOMATED_STARTS_PER_TASK_PER_HOUR = 3;

const HOUR_MS = 60 * 60 * 1000;

/**
 * The per-task circuit breaker: ONE admission for every automated start of a
 * project agent — a direct one (an automation's `task.start_agent` step,
 * another agent's `task_start_agent`) and every automatic retry
 * (`task.agent_retry`), whoever started the run it continues: a run that
 * keeps failing costs the same whoever began it. It admits while the task has
 * taken fewer than {@link AUTOMATED_STARTS_PER_TASK_PER_HOUR} such starts in
 * the last hour — every run row carrying `started_via` or the `auto_retry`
 * trigger, except the broker wait its retry budget already counts as part of
 * the preceding 429 ({@link freeCooldownWaits}) — and records a refusal on
 * the task's timeline as the refused agent (`agent_run.refused`,
 * `task_circuit_breaker`: "<agent> could not start: agent runs are paused on
 * this task"). A start by a person (trigger `manual` or `mention`) carries
 * neither, so it never counts and is never refused here.
 *
 * Transactional: it locks the task row before counting, so two admissions of
 * one task — two agents' starts, a start racing a retry — count one after the
 * other, each inside the transaction that then inserts its run.
 */
export async function admitAutomatedStart(
  tx: TransactionSql,
  args: {
    task: Pick<TaskRow, 'id' | 'organizationId' | 'projectId'>;
    agentId: string;
  },
): Promise<AutomatedStartWindow> {
  await tx`
    SELECT id FROM app.tasks
    WHERE id = ${args.task.id} AND org_id = ${args.task.organizationId}
    FOR UPDATE
  `;
  const window = await automatedStartWindow(tx, args.task);
  if (window.admitted) return window;
  await recordActivity(tx, {
    task: args.task,
    actorType: 'agent',
    actorId: args.agentId,
    action: 'agent_run.refused',
    toValue: 'task_circuit_breaker',
  });
  return window;
}

/** Whether the task may take another automated start now — and, when not,
 * exactly when it may. */
type AutomatedStartWindow =
  | { admitted: true }
  | { admitted: false; retryAfter: number };

/**
 * The circuit's count alone ({@link admitAutomatedStart} without the task
 * row's lock and without the refusal's timeline row): the one rule both the
 * admission and the wake scan (`automations/wakes.ts`) read, so a wake never
 * fires into a closed circuit and waits for its exact `retryAfter` instead.
 */
export async function automatedStartWindow(
  tx: Sql | TransactionSql,
  task: Pick<TaskRow, 'id' | 'organizationId'>,
): Promise<AutomatedStartWindow> {
  const now = Date.now();
  const since = now - HOUR_MS;
  // The cooldown rule reads actual predecessor order. Keep human runs in
  // that order and the row just before the hour's first run: filtering them
  // out first could make an unrelated 429 look adjacent, or charge a wait
  // whose own 429 just aged out. The seq index bounds this to the hour's
  // history plus its predecessor, including any intervening clock rollback.
  // A broker credential rotation is a recovery handoff, not a second piece of
  // automated work: the same free-rotation rule used by the retry budget keeps
  // its first two consecutive 401s out of this circuit. The third rotation is
  // counted, so a genuinely dead grant still closes the task's circuit. A run
  // the provider refused for model capacity is no restart loop either: its
  // retries wait on the model's hold, which spaces them out and ends them.
  // Nor is a run whose restart for a comment found no room in its sandbox:
  // only a new comment ends a run so, and its retry waits for room.
  // Every automatic retry counts, a person's run's included; a person's own
  // start (no provenance, trigger `manual` or `mention`) never does. The
  // trigger column is nullable: a run without one reads as no retry.
  const history = await tx<
    (Pick<AutoRetryRunFacts, 'agentId' | 'status'> & {
      startedAt: number;
      launchedAt: number | null;
      settledAt: number | null;
      automated: boolean;
      failureCode: string | null;
      apiErrorStatus: number | null;
    })[]
  >`
    WITH oldest_recent AS (
      SELECT min(seq) AS seq FROM app.project_agent_runs
      WHERE task_id = ${task.id} AND org_id = ${task.organizationId}
        AND started_at_ms > ${since}
    ), predecessor AS (
      SELECT max(seq) AS seq FROM app.project_agent_runs
      WHERE task_id = ${task.id} AND org_id = ${task.organizationId}
        AND seq < (SELECT seq FROM oldest_recent)
    )
    SELECT started_at_ms::float8 AS "startedAt",
           launched_at_ms::float8 AS "launchedAt",
           settled_at_ms::float8 AS "settledAt",
           (started_via IS NOT NULL
             OR trigger IS NOT DISTINCT FROM 'auto_retry') AS automated,
           agent_id AS "agentId", status, failure_code AS "failureCode",
           api_error_status AS "apiErrorStatus"
    FROM app.project_agent_runs
    WHERE task_id = ${task.id} AND org_id = ${task.organizationId}
      AND seq >= coalesce((SELECT seq FROM predecessor),
                          (SELECT seq FROM oldest_recent))
    ORDER BY seq DESC
  `;
  const facts = history.map((run) => ({
    ...run,
    launchedAt: run.launchedAt ?? undefined,
    settledAt: run.settledAt ?? undefined,
    failureCode: run.failureCode ?? undefined,
    apiErrorStatus: run.apiErrorStatus ?? undefined,
  }));
  const waits = freeCooldownWaits(facts);
  const rotations = freeCredentialRotations(facts);
  const capacity = freeCapacityWaits(facts);
  const recent = history.filter(
    (run, index) =>
      run.automated &&
      run.startedAt > since &&
      !waits[index] &&
      !rotations[index] &&
      !capacity[index],
  );
  if (recent.length < AUTOMATED_STARTS_PER_TASK_PER_HOUR) {
    return { admitted: true };
  }
  return {
    admitted: false,
    retryAfter:
      recent.reduce(
        (oldest, run) => Math.min(oldest, run.startedAt),
        Infinity,
      ) + HOUR_MS,
  };
}

/**
 * Why an in-place start (`moveToInProgress: false`) may not start under this
 * card: a pending task review or a card at In review (`in_review`), or a
 * closed card (`closed`); `null` while the card is open work. One rule for
 * the start itself and for the wake scan (`automations/wakes.ts`), which
 * holds a wake instead of firing an occurrence the start would refuse.
 */
export async function inPlaceStartRefusal(
  tx: Sql | TransactionSql,
  args: {
    organizationId: string;
    task: { id: string; status: string };
  },
): Promise<'in_review' | 'closed' | null> {
  const pendingReviews = await tx<{ id: string }[]>`
    SELECT id FROM app.approvals
    WHERE org_id = ${args.organizationId} AND resource_type = 'task_review'
      AND resource_id = ${args.task.id} AND status = 'pending'
    LIMIT 1
  `;
  if (args.task.status === 'in_review' || pendingReviews.length > 0) {
    return 'in_review';
  }
  if (TERMINAL_STATUSES.has(args.task.status)) return 'closed';
  return null;
}

/** The actor an automation's writes are recorded as on the task timeline —
 * the engine's task natives use the same sentinel. */
const WORKFLOW_ACTOR_ID = 'workflow';

/** The actor the project's dispatch is recorded as on the task timeline. */
const DISPATCH_ACTOR_ID = 'dispatch';

export interface DelegatedAgentStartArgs {
  organizationId: string;
  /** The projects the requester may reach: its session's or run's project,
   * or the projects its automation is bound to. */
  scopeProjectIds: readonly string[];
  taskId: string;
  /** The door the started run answers to — the requesting run's starter. */
  startedBy: string;
  /** The API key the requesting run was started with: the started run is
   * the key's spend too. */
  apiKeyId?: string;
  via: StartedVia;
  /** Assign the task to this agent of the task's project first. */
  agentId?: string;
  /** What the started run addresses first. */
  feedback?: string;
  /** Move the card to In progress (default) or leave it where it is. */
  moveToInProgress?: boolean;
  /** Internal native batch door only; never parsed by task_start_agent. */
  reviewBatch?: TaskReviewBatchStart;
  /**
   * Resume the agent with the answer to the question it asked: the run that
   * asked and the review it is waiting at. The start happens only while that
   * is still the task's open question — that run the task's newest and
   * ended, that review pending and bound to it, the card at In review, the
   * run's agent still the assignee, no live work — and otherwise answers
   * `stale_question` and changes nothing. Without `agentId` it resumes that
   * run's agent, never whoever holds the task now. A deliberate start leaves
   * it out. The review keeps which run carried the answer
   * (`review-answers.ts`): on a standing role's task, an answer goes on in
   * the conversation that asked, and any other start of another agent begins
   * a new one. The tagged `review_repair` form instead consumes one genuine
   * native changes-requested decision under its own guard. It derives the
   * implementer and feedback, preserves intervening decisions, and records
   * a replayable admission without modifying the rejected decision.
   */
  resumeFrom?: TaskAgentResumeFrom;
  /** The wake generation this start covers when its automation run answers
   * to the project's wake target (`wakeGenerationForStart`). Written on the
   * new run only; a reused or replayed start writes nothing. */
  wakeAdmittedSeq?: number;
}

/** Why a resumption's question is no longer the task's open question. */
export type StaleQuestionCause =
  | 'task_moved'
  | 'run_superseded'
  | 'review_changed'
  | 'assignee_changed';

export type DelegatedAgentStart =
  | StaleRepair
  | { outcome: 'review_batch'; batch: TaskReviewBatchResult; replayed?: true }
  | {
      outcome: 'started';
      runId: string;
      taskId: string;
      agentId: string;
      /** The step's first delivery started this run; this one found it. */
      replayed?: true;
      /** Durable source/manager binding for a guarded repair admission. */
      repairReceipt?: TaskAgentRepairReceipt;
      /** The run waits for a worker instead of working yet, and why
       * ({@link withStartWait}); absent when it found one. */
      waiting?: { reason: AgentRunWaitingReason };
    }
  | {
      outcome: 'already_running';
      runId: string;
      taskId: string;
      agentId: string;
    }
  | {
      /** A resumption whose question is no longer the open one. */
      outcome: 'stale_question';
      taskId: string;
      /** The agent it would have resumed; null when no agent was named and
       * the run it names is not this task's. */
      agentId: string | null;
      staleBecause: StaleQuestionCause;
    }
  | {
      /** An in-place start refused: a review is pending. */
      outcome: 'in_review';
      taskId: string;
      agentId: string;
    }
  | {
      /** An in-place start refused: the card is Done or Cancelled. */
      outcome: 'closed';
      taskId: string;
      agentId: string;
      taskStatus: string;
    }
  | {
      /** An agent asked to start itself on another task. */
      outcome: 'self_start';
      taskId: string;
      agentId: string;
    }
  | {
      outcome: 'blocked';
      taskId: string;
      agentId: string;
      /** The open tasks this one depends on. */
      blockedBy: string[];
    }
  | {
      /** A gate of the started agent's dispatch holds the task. */
      outcome: 'held';
      taskId: string;
      agentId: string;
      /** The key of the gate that holds it. */
      gate: string;
    }
  | {
      outcome: 'paused';
      taskId: string;
      agentId: string;
      /** When the oldest counted start leaves the window. */
      retryAfter: number;
    };

/** The one refusal a task outside the requester's reach gets — identical
 * for a missing task, so an opaque id cannot probe another project. */
function taskOutOfScope(): TaskError {
  return new TaskError('TASK_NOT_FOUND', 'Task not found', 404);
}

async function assertDelegatingRun(
  tx: TransactionSql,
  args: {
    organizationId: string;
    via: Extract<StartedVia, { kind: 'agent' }>;
    requireCurrentGrant?: boolean;
  },
): Promise<void> {
  const runs = await tx<
    {
      projectId: string;
      agentId: string;
      sessionId: string;
      startedBy: string;
      startedVia: string | null;
      repairAllowed: boolean;
    }[]
  >`
    SELECT r.project_id AS "projectId", r.agent_id AS "agentId",
           r.session_id AS "sessionId", r.started_by AS "startedBy",
           r.started_via AS "startedVia",
           (${args.requireCurrentGrant !== true} OR (
             EXISTS (SELECT 1 FROM app.project_agents a
               WHERE a.org_id = r.org_id AND a.project_id = r.project_id AND a.id = r.agent_id
                 AND 'task_start_agent' = ANY(a.tools))
             AND EXISTS (SELECT 1 FROM app.sandbox_sessions s
               WHERE s.org_id = r.org_id AND s.session_id = r.session_id
                 AND s.owner_type = 'project_agent' AND s.owner_id = r.agent_id
                 AND s.status IN ${tx([...SANDBOX_SESSION_LIVE_STATUSES])}
                 AND s.expires_at_ms > ${Date.now()})
           )) AS "repairAllowed"
    FROM app.project_agent_runs r
    WHERE r.id = ${args.via.runId} AND r.org_id = ${args.organizationId}
      AND r.agent_id = ${args.via.agentId} AND r.status IN ('queued', 'running')
    LIMIT 1
  `;
  const run = runs[0];
  if (run === undefined) {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'The run asking to start an agent has ended; only a live run may put another agent to work',
      403,
    );
  }
  if (args.requireCurrentGrant === true && !run.repairAllowed) {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'This live manager no longer has the task delegation permission',
      403,
    );
  }
  if (run.startedVia === 'agent') {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'An agent another agent started cannot put further agents to work; report what should happen next instead',
      403,
    );
  }
  if (
    await isTaskRunConfined(tx, {
      organizationId: args.organizationId,
      ...run,
    })
  ) {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'This run was started by a member who can work only their own task; it cannot put other agents to work',
      403,
    );
  }
}

/** The activity actor of the requester: the asking agent, the dispatch
 * sentinel for the project's dispatch, or the workflow sentinel for an
 * automation step. */
function actorOf(via: StartedVia): string {
  if (via.kind === 'agent') return via.agentId;
  return via.kind === 'dispatch' ? DISPATCH_ACTOR_ID : WORKFLOW_ACTOR_ID;
}

/** The agent of one of the task's runs; null when the run is not the
 * task's. */
async function agentOfTaskRun(
  tx: TransactionSql,
  args: { organizationId: string; taskId: string; runId: string },
): Promise<string | null> {
  const rows = await tx<{ agentId: string }[]>`
    SELECT agent_id AS "agentId" FROM app.project_agent_runs
    WHERE id = ${args.runId} AND task_id = ${args.taskId}
      AND org_id = ${args.organizationId}
  `;
  return rows[0]?.agentId ?? null;
}

/**
 * The resumption's precondition, judged on the task row it locks: whether
 * the question the requester answered is still the task's open question.
 * `null` when it is; otherwise the first cause that says why not. Reads
 * only — the caller refuses before it writes anything.
 */
async function staleQuestionCause(
  tx: TransactionSql,
  args: {
    organizationId: string;
    taskId: string;
    /** The agent the resumption would start; null when there is none. */
    agentId: string | null;
    resumeFrom: { runId: string; approvalId: string };
  },
): Promise<StaleQuestionCause | null> {
  const tasks = await tx<
    {
      status: string;
      assigneeType: string | null;
      assigneeId: string | null;
    }[]
  >`
    SELECT status, assignee_type AS "assigneeType",
           assignee_id AS "assigneeId"
    FROM app.tasks
    WHERE id = ${args.taskId} AND org_id = ${args.organizationId}
    FOR UPDATE
  `;
  const card = tasks[0];
  if (card === undefined || card.status !== 'in_review') return 'task_moved';
  const newest = await tx<{ id: string; status: string; agentId: string }[]>`
    SELECT id, status, agent_id AS "agentId" FROM app.project_agent_runs
    WHERE task_id = ${args.taskId} AND org_id = ${args.organizationId}
    ORDER BY seq DESC
    LIMIT 1
  `;
  const source = newest[0];
  if (
    source === undefined ||
    source.id !== args.resumeFrom.runId ||
    !['settled', 'failed', 'cancelled'].includes(source.status)
  ) {
    return 'run_superseded';
  }
  const reviews = await tx<{ id: string; runId: string | null }[]>`
    SELECT id, metadata ->> 'runId' AS "runId" FROM app.approvals
    WHERE org_id = ${args.organizationId} AND resource_type = 'task_review'
      AND resource_id = ${args.taskId} AND status = 'pending'
      AND wf_execution_id IS NULL
    ORDER BY seq DESC
  `;
  if (
    reviews.length !== 1 ||
    reviews[0]?.id !== args.resumeFrom.approvalId ||
    reviews[0].runId !== source.id
  ) {
    return 'review_changed';
  }
  if (
    card.assigneeType !== 'agent' ||
    card.assigneeId !== source.agentId ||
    args.agentId !== source.agentId
  ) {
    return 'assignee_changed';
  }
  return null;
}

export async function startDelegatedAgentRun(
  tx: TransactionSql,
  args: DelegatedAgentStartArgs,
): Promise<DelegatedAgentStart> {
  if (
    args.reviewBatch !== undefined &&
    (args.via.kind !== 'agent' ||
      args.moveToInProgress !== false ||
      args.resumeFrom !== undefined ||
      args.reviewBatch.contextTaskId !== args.taskId)
  )
    throw new TaskError(
      'TASK_REVIEW_INVALID',
      'A native review batch requires its exact in-place context admission',
    );
  const repairFrom =
    args.resumeFrom !== undefined && 'kind' in args.resumeFrom
      ? args.resumeFrom
      : undefined;
  const questionFrom =
    args.resumeFrom !== undefined && !('kind' in args.resumeFrom)
      ? args.resumeFrom
      : undefined;
  if (
    repairFrom !== undefined &&
    (args.via.kind !== 'agent' || args.moveToInProgress === false)
  ) {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'A review repair needs a live manager and the ordinary task lifecycle',
      403,
    );
  }
  const trigger =
    args.via.kind === 'agent'
      ? 'delegated'
      : args.via.kind === 'dispatch'
        ? 'dispatch'
        : 'automation';
  let task = await loadTaskOrThrow(tx, args.taskId, args.organizationId).catch(
    (error: unknown) => {
      if (error instanceof TaskError && error.code === 'TASK_NOT_FOUND') {
        throw taskOutOfScope();
      }
      throw error;
    },
  );
  if (!args.scopeProjectIds.includes(task.projectId)) throw taskOutOfScope();

  // The slot receipt comes first: a re-delivered step answers what its
  // first delivery did, even if the card or the rights moved since.
  if (args.via.kind === 'automation') {
    const receipts = await tx<{ id: string; agentId: string }[]>`
      SELECT id, agent_id AS "agentId" FROM app.project_agent_runs
      WHERE started_via_run_id = ${args.via.runId}
        AND started_via_node_id = ${args.via.nodeId}
        AND task_id = ${task.id} AND trigger = 'automation'
      LIMIT 1
    `;
    const receipt = receipts[0];
    if (receipt !== undefined) {
      return {
        outcome: 'started',
        runId: receipt.id,
        taskId: task.id,
        agentId: receipt.agentId,
        replayed: true,
      };
    }
  }

  const project = await loadProjectOrThrow(tx, task.projectId);
  if (project.archivedAt !== null) {
    throw new TaskError(
      'PROJECT_ARCHIVED',
      'The project is archived; restore it before starting agents in it',
      409,
    );
  }
  if (task.archivedAt !== null) {
    throw new TaskError(
      'TASK_ARCHIVED',
      'The task is archived; restore it before starting an agent on it',
      409,
    );
  }
  if (parseRunStarter(args.startedBy).kind === 'unknown') {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      'This run answers to nobody who may start agents',
      403,
    );
  }
  if (
    !(await runStarterMayEditProject(tx, {
      organizationId: args.organizationId,
      projectId: task.projectId,
      startedBy: args.startedBy,
    }))
  ) {
    throw new TaskError(
      'AGENT_START_FORBIDDEN',
      parseRunStarter(args.startedBy).kind === 'trigger'
        ? 'The schedule this work began with may not start agents in this project any more: it is paused, removed, or its automation is no longer bound to the project'
        : parseRunStarter(args.startedBy).kind === 'dispatch'
          ? "The project's dispatch may not start agents any more: it is switched off, or the project is archived"
          : 'The person this work answers to may no longer edit this project, so no agent can be started for them',
      403,
    );
  }
  if (args.via.kind === 'agent') {
    await assertDelegatingRun(tx, {
      organizationId: args.organizationId,
      via: args.via,
      requireCurrentGrant:
        repairFrom !== undefined || args.reviewBatch !== undefined,
    });
  }
  await assertTaskAutomationEnabled(tx, args.organizationId);

  if (repairFrom !== undefined && args.via.kind === 'agent') {
    const record = await readRepairDecision(tx, task, repairFrom);
    if ('outcome' in record) return record;
    const replay = await replayRepair(
      tx,
      task,
      record,
      args.via.agentId,
      args.agentId,
    );
    if (replay !== null) return replay;
  }
  let preparedRepair: RepairDecision | undefined;
  let agentId = args.agentId ?? task.assigneeId;
  if (args.agentId === undefined && questionFrom !== undefined) {
    // A resumption resumes the agent that asked — its run's own agent, never
    // whoever holds the task now: a task handed to a person, unassigned or
    // passed to another agent since the requester's read is the question's
    // guard to judge (`assignee_changed`), like any other change.
    agentId = await agentOfTaskRun(tx, {
      organizationId: args.organizationId,
      taskId: task.id,
      runId: questionFrom.runId,
    });
  } else if (repairFrom === undefined && agentId === null) {
    throw new TaskError(
      'TASK_NO_AGENT_ASSIGNEE',
      'The task has no agent assignee; name the agent to start',
      409,
    );
  } else if (
    repairFrom === undefined &&
    args.agentId === undefined &&
    task.assigneeType !== 'agent'
  ) {
    throw new TaskError(
      'TASK_NO_AGENT_ASSIGNEE',
      'The task is assigned to someone other than an agent; name the agent to start',
      409,
    );
  }
  if (repairFrom !== undefined) {
    agentId = await agentOfTaskRun(tx, {
      organizationId: args.organizationId,
      taskId: task.id,
      runId: repairFrom.runId,
    });
    if (agentId === null) return staleRepair(task.id, 'source_unavailable');
    if (args.agentId !== undefined && args.agentId !== agentId)
      return staleRepair(task.id, 'assignee_changed', agentId);
  }
  // The agent row is the lock two starts of the same agent queue on
  // (`lockAgentForStart`), taken before any task row.
  const agent =
    agentId === null
      ? null
      : await lockAgentForStart(tx, {
          organizationId: args.organizationId,
          agentId,
          projectId: task.projectId,
        });
  if (agent === null) {
    if (repairFrom !== undefined)
      return staleRepair(task.id, 'source_unavailable', agentId);
    if (args.agentId === undefined && questionFrom !== undefined) {
      // Nobody to resume: the run named is not this task's, or its agent is
      // gone (deleting an agent unassigns its tasks). Not the open question
      // either way; the guard, under the task's row lock, says what changed.
      return {
        outcome: 'stale_question',
        taskId: task.id,
        agentId,
        staleBecause:
          (await staleQuestionCause(tx, {
            organizationId: args.organizationId,
            taskId: task.id,
            agentId: null,
            resumeFrom: questionFrom,
          })) ?? 'assignee_changed',
      };
    }
    throw new TaskError(
      'AGENT_NOT_FOUND',
      'No agent with that id works in this project',
      404,
    );
  }
  if (agent.model === '') {
    throw new TaskError(
      'AGENT_MODEL_MISSING',
      'The agent has no model configured; an editor has to choose one first',
      409,
    );
  }

  if (args.reviewBatch !== undefined && args.via.kind === 'agent') {
    await lockTaskRunStart(tx, args.organizationId, task.id);
    task = await loadTaskOrThrow(tx, task.id, args.organizationId);
    const batch = await replayReviewBatch(tx, {
      organizationId: args.organizationId,
      projectId: task.projectId,
      managerAgentId: args.via.agentId,
      request: args.reviewBatch,
    });
    if (batch !== null)
      return {
        outcome: 'review_batch',
        batch: await projectReviewBatch(tx, batch),
        replayed: true,
      };
  }

  // A resumption checks, under the task's row lock and before anything is
  // written, that it still answers the task's open question.
  if (questionFrom !== undefined) {
    const cause = await staleQuestionCause(tx, {
      organizationId: args.organizationId,
      taskId: task.id,
      agentId: agent.id,
      resumeFrom: questionFrom,
    });
    if (cause !== null) {
      return {
        outcome: 'stale_question',
        taskId: task.id,
        agentId: agent.id,
        staleBecause: cause,
      };
    }
  }

  if (repairFrom !== undefined && args.via.kind === 'agent') {
    await lockTaskRunStart(tx, args.organizationId, task.id);
    task = await loadTaskOrThrow(tx, task.id, args.organizationId);
    const repair = await prepareRepair(
      tx,
      task,
      repairFrom,
      agent.id,
      args.via.agentId,
    );
    if ('outcome' in repair) return repair;
    preparedRepair = repair;
  }

  // The task's own live run carries the work: a schedule's occurrence that
  // finds its role still working, or a request for work already under way.
  const live = await tx<
    { id: string; agentId: string; withdrawable: boolean }[]
  >`
    SELECT id, agent_id AS "agentId",
           (waiting_for_capacity_at_ms IS NOT NULL AND launched_at_ms IS NULL)
             AS withdrawable
    FROM app.project_agent_runs
    WHERE task_id = ${task.id} AND status IN ('queued', 'running')
    LIMIT 1
  `;
  let liveRun: (typeof live)[number] | undefined = live[0];
  // Another agent's run that still waits for a worker and never launched
  // has done nothing yet: handing the task to this agent withdraws it, as a
  // person's reassignment does — once every check below has admitted the
  // start, so a start refused for another reason leaves it waiting.
  let withdraw = false;
  if (
    liveRun !== undefined &&
    liveRun.agentId !== agent.id &&
    liveRun.withdrawable
  ) {
    withdraw = true;
    liveRun = undefined;
  }
  if (liveRun !== undefined) {
    if (liveRun.agentId !== agent.id) {
      throw new TaskError(
        'TASK_HAS_LIVE_RUN',
        'Another agent is working this task; it cannot pass to a different agent until that run ends',
        409,
      );
    }
    return {
      outcome: 'already_running',
      runId: liveRun.id,
      taskId: task.id,
      agentId: agent.id,
    };
  }

  // An in-place start leaves the card where it stands, so it starts only
  // under open work. Checked before anything is assigned: a refused start
  // changes nothing on the task.
  if (args.moveToInProgress === false) {
    const refusal = await inPlaceStartRefusal(tx, {
      organizationId: args.organizationId,
      task,
    });
    if (refusal === 'in_review') {
      return { outcome: 'in_review', taskId: task.id, agentId: agent.id };
    }
    if (refusal === 'closed') {
      return {
        outcome: 'closed',
        taskId: task.id,
        agentId: agent.id,
        taskStatus: task.status,
      };
    }
  }

  // A run works its own task: an agent that wants more work done hands it
  // to another agent, and is not put to work on another task beside its own.
  if (args.via.kind === 'agent' && args.via.agentId === agent.id) {
    return { outcome: 'self_start', taskId: task.id, agentId: agent.id };
  }

  // The fences of the started agent's dispatch: its gates, and on a board
  // it serves, that source's label filter. Its own pass judged them already.
  if (args.via.kind !== 'dispatch') {
    const fence = await readDispatchStartFence(tx, {
      organizationId: args.organizationId,
      dispatchProjectId: agent.projectId,
      task,
    });
    if (fence?.kind === 'filtered') {
      throw new TaskError(
        'AGENT_START_FORBIDDEN',
        fence.by === 'labels'
          ? "The dispatch that serves this board for the agent does not take this task: the task fails the board's label filter"
          : 'The dispatch that serves this board for the agent does not take this task: it takes no ready work from the column the task is in',
        403,
      );
    }
    if (fence?.kind === 'held') {
      return {
        outcome: 'held',
        taskId: task.id,
        agentId: agent.id,
        gate: fence.gate,
      };
    }
  }

  const blockers = await openTaskBlockerIds(tx, task.id);
  if (blockers.length > 0) {
    return {
      outcome: 'blocked',
      taskId: task.id,
      agentId: agent.id,
      blockedBy: blockers,
    };
  }

  const budget = await admitAutomatedStart(tx, { task, agentId: agent.id });
  if (!budget.admitted) {
    return {
      outcome: 'paused',
      taskId: task.id,
      agentId: agent.id,
      retryAfter: budget.retryAfter,
    };
  }

  if (withdraw && !(await withdrawWaitingAgentRunInTx(tx, task))) {
    // A wake took it a moment ago: it is about to work.
    throw new TaskError(
      'TASK_HAS_LIVE_RUN',
      'Another agent is working this task; it cannot pass to a different agent until that run ends',
      409,
    );
  }
  if (task.assigneeType !== 'agent' || task.assigneeId !== agent.id) {
    await agentAssignTaskToAgentTrusted(tx, {
      task,
      agentId: agent.id,
      actorId: actorOf(args.via),
    });
    task = await loadTaskOrThrow(tx, task.id, args.organizationId);
  }
  const reviewBatch =
    args.reviewBatch !== undefined && args.via.kind === 'agent'
      ? await admitReviewBatch(tx, {
          organizationId: args.organizationId,
          projectId: task.projectId,
          reviewerAgentId: agent.id,
          managerAgentId: args.via.agentId,
          issuerRunId: args.via.runId,
          request: args.reviewBatch,
        })
      : undefined;
  const kicked = await kickAgentRun(tx, {
    organizationId: args.organizationId,
    projectId: task.projectId,
    taskId: task.id,
    agentId: agent.id,
    harness: agent.harness,
    model: agent.model,
    ...(agent.modelProvider !== null
      ? { modelProvider: agent.modelProvider }
      : {}),
    startedBy: args.startedBy,
    ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    trigger,
    startedVia: args.via,
    inPlace: args.moveToInProgress === false,
    ...(args.wakeAdmittedSeq !== undefined
      ? { wakeAdmittedSeq: args.wakeAdmittedSeq }
      : {}),
    ...(reviewBatch !== undefined ? { reviewBatchId: reviewBatch.id } : {}),
    ...(preparedRepair !== undefined
      ? { feedback: repairFeedback(preparedRepair, args.feedback) }
      : args.feedback !== undefined && args.feedback.trim() !== ''
        ? { feedback: args.feedback }
        : {}),
  });
  if (kicked.reused) {
    if (reviewBatch !== undefined)
      throw new TaskError(
        'TASK_HAS_LIVE_RUN',
        'Review context changed during admission; reconcile before retrying',
        409,
      );
    return {
      outcome: 'already_running',
      runId: kicked.runId,
      taskId: task.id,
      agentId: agent.id,
    };
  }
  if (reviewBatch !== undefined)
    return {
      outcome: 'review_batch',
      batch: await projectReviewBatch(tx, reviewBatch),
    };
  if (args.moveToInProgress !== false) {
    await agentHandTaskToInProgressTrusted(tx, {
      organizationId: args.organizationId,
      taskId: task.id,
      actorId: actorOf(args.via),
    });
  }
  if (questionFrom !== undefined) {
    await recordQuestionAnswer(tx, {
      organizationId: args.organizationId,
      taskId: task.id,
      approvalId: questionFrom.approvalId,
      runId: kicked.runId,
    });
  }
  const repairReceipt =
    preparedRepair !== undefined && args.via.kind === 'agent'
      ? await recordRepairAdmission(tx, task, preparedRepair, {
          runId: kicked.runId,
          implementationAgentId: agent.id,
          managerAgentId: args.via.agentId,
          issuerRunId: args.via.runId,
        })
      : undefined;
  return {
    outcome: 'started',
    runId: kicked.runId,
    taskId: task.id,
    agentId: agent.id,
    ...(repairReceipt !== undefined ? { repairReceipt } : {}),
  };
}

/**
 * A started answer with the wait its run faces: no free agent worker and no
 * slot left, or only a worker being destroyed (`predictWorkerWait`). Read
 * after the start's transaction commits, outside it, so the answer never
 * holds the start up. Every other answer passes through unchanged.
 */
export async function withStartWait(
  sql: Sql,
  organizationId: string,
  outcome: DelegatedAgentStart,
): Promise<DelegatedAgentStart> {
  if (outcome.outcome !== 'started') return outcome;
  const reason = await predictWorkerWait(sql, {
    organizationId,
    runId: outcome.runId,
  });
  return reason === null ? outcome : { ...outcome, waiting: { reason } };
}
