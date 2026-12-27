import {
  DISPATCH_DEFAULTS,
  DISPATCH_RUNS_LISTED,
  type DispatchHistoryAgent,
  type DispatchServingAgents,
  type DispatchAgentRun,
  type DispatchAgentRunCounts,
  type DispatchIdleReason,
  type ProjectDispatch,
  type ProjectDispatchStatus,
} from '@tale/shared/schemas/project-dispatch';
import type { Sql, TransactionSql } from 'postgres';

import { isAgentRunWaitingReason } from '../../../lib/shared/agent-run-waiting.ts';
import { managedConfigurationHash } from '../../core/lib/config_store/value_hash.ts';
import {
  assertReadable,
  checkProjectAdministrable,
  loadProjectOrThrow,
  readableProjectsAmong,
  type ProjectAuthContext,
} from '../projects/service.ts';
import { projectSessionRoom } from '../sandbox/sessions.ts';
import {
  gateRecoverBelow,
  judgeGate,
  readGateStates,
  type GateState,
} from './dispatch-gates.ts';
import {
  agentsServingProject,
  dispatchesServing,
  judgeDispatchSources,
  sourceView,
} from './dispatch-reach.ts';
import { nextRoleOccurrence } from './dispatch-roles.ts';
import {
  dispatchConfigurationValue,
  readDispatchRow,
} from './dispatch-store.ts';
import { listModelCapacityHolds } from './model-capacity-holds.ts';

/**
 * What a project's dispatch is doing, for the people who read the project:
 * every agent of its pool with how many runs it holds by what they do (on
 * every board it serves), the oldest of them (at most
 * `DISPATCH_RUNS_LISTED`), or why it is idle, its standing roles with their
 * next and last occurrence, the other boards it serves (each reachable now
 * or skipped with why) and its reviewers, the dispatches of other projects
 * that serve this one, the models it waits on, the organization's agent
 * workers against the pool, and its recent passes. The answer to "why is this agent idle" is read here, from the run
 * ledger and the passes, never from where the cards stand on the board.
 *
 * Another project is named only to a reader who may read it: a run on a
 * board the reader may not read is counted, never listed (its task's title
 * and number stay on that board), and a board it serves or a dispatch that
 * serves it answers without its name ({@link nameIfReadable}).
 */

/** Why an agent of the pool works on nothing now. */
export type DispatchAgentIdleReason = DispatchIdleReason;
export type DispatchPoolAgent = ProjectDispatchStatus['pool'][number];
export type { DispatchAgentRun, ProjectDispatchStatus };

const PASSES_SHOWN = 20;

/**
 * Other projects' agents this board's tasks name: an assignee, a reviewer, or
 * one that acted, commented or ran there. History keeps their names when no
 * dispatch serves the board any more (`TASK-R100`), so only a deleted agent
 * reads as deleted.
 */
async function boardHistoryAgents(
  sql: Sql,
  args: { organizationId: string; projectId: string },
): Promise<DispatchHistoryAgent[]> {
  return sql<DispatchHistoryAgent[]>`
    SELECT a.id AS "agentId", a.name
    FROM app.project_agents a
    WHERE a.org_id = ${args.organizationId}
      AND a.project_id <> ${args.projectId}
      AND a.id IN (
        WITH board AS (
          SELECT id, assignee_type, assignee_id, reviewer_agent_id
          FROM app.tasks
          WHERE org_id = ${args.organizationId}
            AND project_id = ${args.projectId}
        )
        SELECT assignee_id FROM board WHERE assignee_type = 'agent'
        UNION
        SELECT reviewer_agent_id FROM board WHERE reviewer_agent_id IS NOT NULL
        UNION
        SELECT x.actor_id FROM board b
        JOIN app.task_activity x ON x.task_id = b.id
        WHERE x.actor_type = 'agent'
        UNION
        SELECT m.author_id FROM board b
        JOIN app.task_discussion_message_meta m ON m.task_id = b.id
        WHERE m.author_type = 'agent'
        UNION
        SELECT r.agent_id FROM board b
        JOIN app.project_agent_runs r ON r.task_id = b.id
      )
    ORDER BY a.name, a.id
  `;
}

/** The other projects' agents this project's board names, for anyone who
 * reads the project: those their dispatches put to work on it now
 * (`agentsServingProject`), which it also offers to assign and to review, and
 * those only its history holds, which it only names. */
export async function readAgentsServingProject(
  sql: Sql,
  auth: ProjectAuthContext,
  projectId: string,
): Promise<DispatchServingAgents> {
  const project = await loadProjectOrThrow(sql, projectId);
  assertReadable(project, auth);
  const agents = await agentsServingProject(sql, {
    organizationId: auth.organizationId,
    projectId,
  });
  const readable = await readableProjectsAmong(
    sql,
    auth,
    agents.map((agent) => agent.projectId),
  );
  const serving = new Set(agents.map((agent) => agent.agentId));
  const history = await boardHistoryAgents(sql, {
    organizationId: auth.organizationId,
    projectId,
  });
  return {
    agents: agents.map((agent) =>
      withReadableName(readable, agent, 'projectName'),
    ),
    history: history.filter((agent) => !serving.has(agent.agentId)),
  };
}

/**
 * The dispatch as a reader who may not administer it reads it: a board it
 * serves that they may not read is listed without the labels that select
 * its work, and each gate without the labels that name a label of none of
 * the projects they read (`readLabels`, case-folded: the dispatch's own and
 * the boards it serves they may read) — and without the gate itself once
 * none of its labels is left, since it governs only work on boards they may
 * not read. Whoever administers the dispatch reads it whole
 * ({@link readDispatchAsReader}): a save names the version it read.
 */
export function dispatchAsReadBy(
  config: ProjectDispatch,
  readable: ReadonlySet<string>,
  readLabels: ReadonlySet<string>,
): ProjectDispatch {
  const hidden = (config.sources ?? []).filter(
    (source) => !readable.has(source.projectId),
  );
  if (hidden.length === 0) return config;
  const { sources, gates, ...rest } = config;
  const shownGates = (gates ?? []).flatMap((gate) => {
    if (gate.labels === undefined) return [gate];
    const labels = gate.labels.filter((name) =>
      readLabels.has(name.toLowerCase()),
    );
    return labels.length === 0 ? [] : [{ ...gate, labels }];
  });
  return {
    ...rest,
    ...(sources !== undefined
      ? {
          sources: sources.map((source) => {
            if (readable.has(source.projectId)) return source;
            const { labels: _withheld, ...shown } = source;
            return shown;
          }),
        }
      : {}),
    ...(gates !== undefined ? { gates: shownGates } : {}),
  };
}

/**
 * The dispatch of a project as the caller reads it: whole for whoever may
 * administer it, else {@link dispatchAsReadBy} — reading the labels of the
 * projects they may read only when a board it serves is hidden from them
 * and a gate names labels.
 */
export async function readDispatchAsReader(
  sql: Sql | TransactionSql,
  auth: ProjectAuthContext,
  args: {
    projectId: string;
    config: ProjectDispatch;
    administers: boolean;
    /** The projects the caller may read, when the caller already knows. */
    readable?: ReadonlySet<string>;
  },
): Promise<ProjectDispatch> {
  const sourceIds = (args.config.sources ?? []).map(
    (source) => source.projectId,
  );
  if (args.administers || sourceIds.length === 0) return args.config;
  const readable =
    args.readable ?? (await readableProjectsAmong(sql, auth, sourceIds));
  if (sourceIds.every((projectId) => readable.has(projectId))) {
    return args.config;
  }
  const names = [
    ...new Set(
      (args.config.gates ?? []).flatMap((gate) =>
        (gate.labels ?? []).map((name) => name.toLowerCase()),
      ),
    ),
  ];
  const readProjects = [
    args.projectId,
    ...sourceIds.filter((projectId) => readable.has(projectId)),
  ];
  const rows =
    names.length === 0
      ? []
      : await sql<{ name: string }[]>`
          SELECT DISTINCT lower(name) AS name FROM app.task_labels
          WHERE org_id = ${auth.organizationId}
            AND project_id = ANY(${readProjects})
            AND lower(name) = ANY(${names})
        `;
  return dispatchAsReadBy(
    args.config,
    readable,
    new Set(rows.map((row) => row.name)),
  );
}

/** Another project's name, for a reader who may read that project; null
 * otherwise, so nothing of it reaches who may not. */
export function nameIfReadable(
  readable: ReadonlySet<string>,
  projectId: string,
  name: string | null,
): string | null {
  return readable.has(projectId) ? name : null;
}

/** The row with its project's name under `key` kept for a reader who may
 * read that project, and null for anyone else ({@link nameIfReadable}). */
function withReadableName<
  Row extends { projectId: string },
  Key extends keyof Row & string,
>(
  readable: ReadonlySet<string>,
  row: Row,
  key: Key,
): Omit<Row, Key> & Record<Key, string | null> {
  const name = row[key];
  return {
    ...row,
    [key]: nameIfReadable(
      readable,
      row.projectId,
      typeof name === 'string' ? name : null,
    ),
  };
}

export async function readProjectDispatchStatus(
  sql: Sql,
  auth: ProjectAuthContext,
  projectId: string,
): Promise<ProjectDispatchStatus> {
  const project = await loadProjectOrThrow(sql, projectId);
  assertReadable(project, auth);
  const organizationId = auth.organizationId;
  const canEdit = checkProjectAdministrable(project, auth);
  // A dispatch a newer version stored in a shape this one cannot read is
  // there, starts nothing and is kept: the readback says so instead of
  // offering to set one up over it.
  const storedRow = await readDispatchRow(sql, organizationId, projectId);
  const unreadable = storedRow === 'unreadable';
  const stored = unreadable ? null : storedRow;
  const { cap, inFlight } = await projectSessionRoom(sql, organizationId);
  const holds = await listModelCapacityHolds(sql, organizationId);
  const now = Date.now();
  const activeHolds = holds.filter((hold) => hold.heldUntilMs > now);
  const serving = await dispatchesServing(sql, { organizationId, projectId });
  if (stored === null) {
    const readable = await readableProjectsAmong(
      sql,
      auth,
      serving.map((row) => row.projectId),
    );
    const servedBy = serving.map((row) =>
      withReadableName(readable, row, 'name'),
    );
    return {
      configured: unreadable,
      unreadable,
      config: null,
      hash: null,
      canEdit,
      state: null,
      pool: [],
      standingRoles: [],
      sources: [],
      reviewers: [],
      servedBy,
      holds: activeHolds.map(holdView),
      gates: [],
      workers: { limit: cap, inUse: inFlight },
      poolExceedsWorkers: false,
      passes: [],
    };
  }
  const config = stored.config;
  const states = await sql<
    {
      lastPassAt: number | null;
      lastStartAt: number | null;
      nextPassAt: number | null;
      lastStopReason: string | null;
    }[]
  >`
    SELECT last_pass_at_ms::float8 AS "lastPassAt",
           last_start_at_ms::float8 AS "lastStartAt",
           next_pass_at_ms::float8 AS "nextPassAt",
           last_stop_reason AS "lastStopReason"
    FROM app.project_dispatch_state WHERE project_id = ${projectId}
  `;
  const state = states[0] ?? null;
  const roles = config.standingRoles ?? [];
  const agentIds = [
    ...new Set([
      ...config.agents,
      ...roles.map((role) => role.agentId),
      ...(config.reviewers ?? []),
    ]),
  ];
  const agents =
    agentIds.length === 0
      ? []
      : await sql<
          {
            id: string;
            name: string;
            model: string;
            modelProvider: string | null;
          }[]
        >`
          SELECT id, name, model, model_provider AS "modelProvider"
          FROM app.project_agents
          WHERE org_id = ${organizationId} AND project_id = ${projectId}
            AND id = ANY(${agentIds})
        `;
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  // Every live run of the agents, on whichever board, counted by what it
  // does; and the oldest of each agent's, listed: an agent kept on hundreds
  // of tasks reads in one small answer.
  const tallies =
    agentIds.length === 0
      ? []
      : await sql<RunTally[]>`
          SELECT r.agent_id AS "agentId", r.project_id AS "projectId",
                 r.status,
                 r.waiting_for_capacity_at_ms IS NOT NULL AS parked,
                 r.waiting_reason AS reason, count(*)::int AS count
          FROM app.project_agent_runs r
          WHERE r.org_id = ${organizationId}
            AND r.agent_id = ANY(${agentIds})
            AND r.status IN ('queued', 'running')
          GROUP BY r.agent_id, r.project_id, r.status, parked, r.waiting_reason
        `;
  // The other projects this answer would name — the boards of those runs,
  // the boards it serves and the dispatches serving it — and which of them
  // the reader may read.
  const readable = await readableProjectsAmong(sql, auth, [
    projectId,
    ...tallies.map((tally) => tally.projectId),
    ...(config.sources ?? []).map((source) => source.projectId),
    ...serving.map((row) => row.projectId),
  ]);
  const listedBoards = [
    ...new Set(
      tallies
        .map((tally) => tally.projectId)
        .filter((board) => readable.has(board)),
    ),
  ];
  const runs =
    listedBoards.length === 0
      ? []
      : await sql<
          (Omit<DispatchAgentRun, 'waitingReason'> & {
            agentId: string;
            parked: boolean;
            reason: string | null;
          })[]
        >`
          SELECT listed."runId", listed."taskId", listed."agentId",
                 listed."projectId",
                 t.number AS "taskNumber", t.title AS "taskTitle",
                 listed.status, listed.parked, listed.reason
          FROM (
            SELECT r.id AS "runId", r.task_id AS "taskId",
                   r.agent_id AS "agentId", r.project_id AS "projectId",
                   r.status,
                   r.waiting_for_capacity_at_ms IS NOT NULL AS parked,
                   r.waiting_reason AS reason,
                   row_number() OVER (
                     PARTITION BY r.agent_id ORDER BY r.started_at_ms, r.id
                   ) AS place
            FROM app.project_agent_runs r
            WHERE r.org_id = ${organizationId}
              AND r.agent_id = ANY(${agentIds})
              AND r.project_id = ANY(${listedBoards})
              AND r.status IN ('queued', 'running')
          ) listed
          JOIN app.tasks t ON t.id = listed."taskId"
          WHERE listed.place <= ${DISPATCH_RUNS_LISTED}
          ORDER BY listed."agentId", listed.place
        `;
  const runsByAgent = new Map<string, DispatchAgentRun[]>();
  for (const run of runs) {
    const list = runsByAgent.get(run.agentId) ?? [];
    list.push({
      runId: run.runId,
      taskId: run.taskId,
      projectId: run.projectId,
      taskNumber: run.taskNumber,
      taskTitle: run.taskTitle,
      status: run.status,
      waitingReason: runWaitingReason(run),
    });
    runsByAgent.set(run.agentId, list);
  }
  const countsByAgent = countRunsByAgent(tallies);
  const heldUntilOf = (agent: {
    model: string;
    modelProvider: string | null;
  }): number | null =>
    activeHolds.find(
      (hold) =>
        hold.model === agent.model &&
        hold.modelProvider === (agent.modelProvider ?? ''),
    )?.heldUntilMs ?? null;
  const perAgent =
    config.perAgentConcurrency ?? DISPATCH_DEFAULTS.perAgentConcurrency;
  const pool: DispatchPoolAgent[] = config.agents.flatMap((agentId) => {
    const agent = agentById.get(agentId);
    if (agent === undefined) return [];
    const agentRuns = runsByAgent.get(agentId) ?? [];
    const runCounts = countsByAgent.get(agentId) ?? emptyRunCounts();
    const heldUntil = heldUntilOf(agent);
    return [
      {
        agentId,
        name: agent.name,
        model: agent.model,
        modelProvider: agent.modelProvider,
        runs: agentRuns,
        runCounts,
        capacity: perAgent,
        modelHeldUntil: heldUntil,
        idle:
          runCounts.total > 0
            ? null
            : idleReason({
                enabled: config.enabled,
                heldUntil,
                lastStopReason: state?.lastStopReason ?? null,
              }),
      },
    ];
  });
  const roleTaskIds = [...new Set(roles.map((role) => role.taskId))];
  const roleTasks =
    roleTaskIds.length === 0
      ? []
      : await sql<{ id: string; title: string }[]>`
          SELECT id, title FROM app.tasks
          WHERE org_id = ${organizationId} AND id = ANY(${roleTaskIds})
        `;
  const titleOf = new Map(roleTasks.map((task) => [task.id, task.title]));
  const lastOccurrences =
    roles.length === 0
      ? []
      : await sql<
          {
            key: string;
            label: string;
            outcome: string;
            runId: string | null;
            reason: string | null;
            at: number;
          }[]
        >`
          SELECT DISTINCT ON (role_key) role_key AS key, label, outcome,
                 run_id AS "runId", reason,
                 occurrence_at_ms::float8 AS at
          FROM app.project_standing_role_occurrences
          WHERE project_id = ${projectId}
          ORDER BY role_key, occurrence_at_ms DESC
        `;
  const lastOf = new Map(lastOccurrences.map((row) => [row.key, row]));
  const passes = await sql<
    {
      id: string;
      trigger: string;
      startedAt: number;
      stopReason: string;
      started: number;
      held: number;
      nextPassAt: number | null;
    }[]
  >`
    SELECT id, trigger, started_at_ms::float8 AS "startedAt",
           stop_reason AS "stopReason",
           jsonb_array_length(started)::int AS started,
           jsonb_array_length(held)::int AS held,
           next_pass_at_ms::float8 AS "nextPassAt"
    FROM app.project_dispatch_passes
    WHERE project_id = ${projectId}
    ORDER BY started_at_ms DESC
    LIMIT ${PASSES_SHOWN}
  `;
  // What of the dispatch the reader reads: a board it serves that they may
  // not read is listed without its labels, and so are the gates
  // (`dispatchAsReadBy`).
  const shown = await readDispatchAsReader(sql, auth, {
    projectId,
    config,
    administers: canEdit,
    readable,
  });
  const gateStates =
    (shown.gates ?? []).length === 0
      ? new Map<string, GateState>()
      : await readGateStates(sql, projectId);
  const gates = (shown.gates ?? []).map((gate) => {
    const gateState = gateStates.get(gate.key);
    const verdict = judgeGate(gate, gateState, now);
    return {
      key: gate.key,
      labels: gate.labels ?? null,
      held: verdict.held,
      stale: verdict.stale,
      holdAt: gate.holdAt ?? null,
      recoverBelow: gateRecoverBelow(gate),
      whenStale: gate.whenStale ?? DISPATCH_DEFAULTS.gateWhenStale,
      value: gateState?.value ?? null,
      reason: gateState?.reason ?? null,
      reportedAt: gateState?.reportedAt ?? null,
      reportedBy: gateState?.reportedBy ?? null,
      spacedUntil: verdict.spacedUntil,
    };
  });
  const sources = await judgeDispatchSources(sql, {
    organizationId,
    sources: shown.sources ?? [],
    authorityUserId: stored.updatedBy,
  });
  const configValue = dispatchConfigurationValue(projectId, shown);
  return {
    configured: true,
    unreadable: false,
    config: shown,
    hash: managedConfigurationHash(configValue),
    canEdit,
    state,
    pool,
    sources: sources.map((source) =>
      withReadableName(readable, sourceView(shown, source), 'name'),
    ),
    reviewers: (config.reviewers ?? []).map((agentId) => ({
      agentId,
      name: agentById.get(agentId)?.name ?? null,
    })),
    servedBy: serving.map((row) => withReadableName(readable, row, 'name')),
    standingRoles: roles.map((role) => {
      const last = lastOf.get(role.key);
      return {
        key: role.key,
        agentId: role.agentId,
        taskId: role.taskId,
        taskTitle: titleOf.get(role.taskId) ?? null,
        mode: role.mode ?? null,
        cron: role.cron,
        timezone: role.timezone,
        nextAt: nextRoleOccurrence(role, now),
        last:
          last === undefined
            ? null
            : {
                label: last.label,
                outcome: last.outcome,
                runId: last.runId,
                reason: last.reason,
                at: last.at,
              },
      };
    }),
    holds: activeHolds.map(holdView),
    gates,
    workers: { limit: cap, inUse: inFlight },
    poolExceedsWorkers:
      config.enabled &&
      Math.min(config.maxConcurrentRuns, config.agents.length * perAgent) > cap,
    passes,
  };
}

function holdView(hold: {
  modelProvider: string;
  model: string;
  heldUntilMs: number;
  consecutive: number;
  firstRefusedAtMs: number;
}) {
  return {
    modelProvider: hold.modelProvider,
    model: hold.model,
    heldUntil: hold.heldUntilMs,
    consecutive: hold.consecutive,
    firstRefusedAt: hold.firstRefusedAtMs,
  };
}

/** One group of an agent's live runs: the board they are on, their
 * status, whether they wait, why, and how many runs share all four. */
export interface RunTally {
  agentId: string;
  projectId: string;
  status: 'queued' | 'running';
  parked: boolean;
  reason: string | null;
  count: number;
}

/** Why a live run waits instead of working: null while it does not, its
 * stored reason when this version knows it, else `unknown`. */
function runWaitingReason(run: {
  parked: boolean;
  reason: string | null;
}): string | null {
  if (!run.parked) return null;
  return isAgentRunWaitingReason(run.reason) ? run.reason : 'unknown';
}

function emptyRunCounts(): DispatchAgentRunCounts {
  return { total: 0, running: 0, queued: 0, waiting: {} };
}

/** Each agent's live runs counted by what they do: working, queued to take
 * a worker, or waiting, by why — the same reason the listed run shows. */
export function countRunsByAgent(
  tallies: readonly RunTally[],
): Map<string, DispatchAgentRunCounts> {
  const counts = new Map<string, DispatchAgentRunCounts>();
  for (const tally of tallies) {
    const agent = counts.get(tally.agentId) ?? emptyRunCounts();
    agent.total += tally.count;
    const waiting = runWaitingReason(tally);
    if (tally.status === 'running') {
      agent.running += tally.count;
    } else if (waiting === null) {
      agent.queued += tally.count;
    } else {
      agent.waiting[waiting] = (agent.waiting[waiting] ?? 0) + tally.count;
    }
    counts.set(tally.agentId, agent);
  }
  return counts;
}

/** Why an agent with no run is idle, from its model's hold and the last
 * pass's stop. */
export function idleReason(args: {
  enabled: boolean;
  heldUntil: number | null;
  lastStopReason: string | null;
}): DispatchAgentIdleReason {
  if (!args.enabled) return 'disabled';
  if (args.heldUntil !== null) return 'model_capacity';
  switch (args.lastStopReason) {
    case 'host_pressure':
      return 'host_pressure';
    case 'org_limit':
      return 'org_limit';
    // Waiting for the next start: the spacing, the next wave of a model
    // that answered again, or the pass that goes on at once after one ran
    // out of time.
    case 'pacing':
    case 'model_ramp':
    case 'budget':
      return 'pacing';
    case 'gated':
      return 'gated';
    case 'automation_disabled':
    case 'disabled':
      return 'disabled';
    case 'model_capacity':
      return 'model_capacity';
    case null:
      return 'unknown';
    default:
      return 'no_ready_work';
  }
}
