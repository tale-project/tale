import {
  DISPATCH_DEFAULTS,
  DISPATCH_STATUSES,
  storedProjectDispatchSchema,
  type DispatchGateReport,
  type ProjectDispatch,
  type ProjectDispatchGate,
} from '@tale/shared/schemas/project-dispatch';
import type { Sql, TransactionSql } from 'postgres';

import {
  assertProjectActive,
  assertProjectAdministrable,
  loadProjectOrThrow,
  type ProjectAuthContext,
} from '../projects/service.ts';
import { sourceStatuses } from './dispatch-reach.ts';
import { requestDispatchPassInTx } from './dispatch-requests.ts';
import { isStandingRoleTask } from './dispatch-roles.ts';
import { readStoredDispatch } from './dispatch-store.ts';
import { TaskError } from './errors.ts';

/**
 * A dispatch's gates (migration 0210): signals from outside the platform
 * that hold the ready work they govern. The fleet this was built for held
 * its optional CI-producing work while the hosted runners' queue was full,
 * by rules an agent was asked to apply in its head; a gate is the same rule
 * as data, for any signal: something outside reports a state or a value, the
 * gate judges a value with hysteresis, and a pass leaves the work it governs
 * alone while it holds. A report nobody repeats goes stale, and the gate
 * then does what it declares (`whenStale`): an external system that stops
 * reporting can neither hold the fleet for ever nor, where it must not, let
 * it run unwatched.
 */

/** What was last reported on a gate. */
export interface GateState {
  held: boolean;
  value: number | null;
  reason: string | null;
  reportedAt: number | null;
  reportedBy: string | null;
  lastStartAt: number | null;
}

/** A gate as a pass judges it now. */
export interface GateVerdict {
  key: string;
  /** It holds the work it governs. */
  held: boolean;
  /** No report within its `staleAfterSeconds` (or none yet). */
  stale: boolean;
  /** Starts of the work it governs wait until then for its spacing; null
   * when they need not. */
  spacedUntil: number | null;
}

export function gateRecoverBelow(gate: ProjectDispatchGate): number | null {
  if (gate.holdAt === undefined) return null;
  return gate.recoverBelow ?? gate.holdAt / 2;
}

/** How a gate stands at `now`, from what was last reported on it. */
export function judgeGate(
  gate: ProjectDispatchGate,
  state: GateState | undefined,
  now: number,
): GateVerdict {
  const staleAfterMs =
    (gate.staleAfterSeconds ?? DISPATCH_DEFAULTS.gateStaleAfterSeconds) * 1000;
  const whenStale = gate.whenStale ?? DISPATCH_DEFAULTS.gateWhenStale;
  const reportedAt = state?.reportedAt ?? null;
  const stale = reportedAt === null || now - reportedAt > staleAfterMs;
  const held = stale ? whenStale === 'hold' : state?.held === true;
  const spacingMs = (gate.startSpacingSeconds ?? 0) * 1000;
  const lastStartAt = state?.lastStartAt ?? null;
  const spacedUntil =
    spacingMs > 0 && lastStartAt !== null && now < lastStartAt + spacingMs
      ? lastStartAt + spacingMs
      : null;
  return { key: gate.key, held, stale, spacedUntil };
}

/** The state a report leaves a gate in: a reported state as it is; a value
 * at or above `holdAt` holds, and a held gate opens only below
 * `recoverBelow`. A value on a gate that judges none is refused. */
export function applyGateReport(
  gate: ProjectDispatchGate,
  previouslyHeld: boolean,
  report: DispatchGateReport,
): { held: boolean } | { refused: 'value_without_threshold' } {
  if ('state' in report) return { held: report.state === 'hold' };
  const recoverBelow = gateRecoverBelow(gate);
  if (gate.holdAt === undefined || recoverBelow === null) {
    return { refused: 'value_without_threshold' };
  }
  if (report.value >= gate.holdAt) return { held: true };
  return { held: previouslyHeld && report.value >= recoverBelow };
}

/** Whether a gate governs a task: every task when the gate names no labels,
 * else a task carrying one of them. `labelIds` are the gate's label names
 * resolved to the project's label ids. */
export function gateGoverns(
  gate: ProjectDispatchGate,
  gateLabelIds: readonly string[],
  taskLabelIds: readonly string[],
): boolean {
  if (gate.labels === undefined) return true;
  return taskLabelIds.some((id) => gateLabelIds.includes(id));
}

/**
 * Which ready tasks take part in a pass, by the gates: a task a held gate
 * governs waits (`gate:<key>`); a gate with start spacing lets one start of
 * its work through per spacing — while its spacing runs none of its tasks
 * takes part, otherwise only the best-ranked one does (`gate_spacing` for the
 * rest). Deciding it before the plan keeps a gated task at the top of the
 * queue from taking the place of work no gate holds. `candidates` come
 * best-ranked first.
 */
export function gateCandidates<
  C extends {
    taskId: string;
    assigneeAgentId: string | null;
    labelIds: string[];
  },
>(args: {
  gates: readonly ProjectDispatchGate[];
  states: ReadonlyMap<string, GateState>;
  gateLabelIds: ReadonlyMap<string, readonly string[]>;
  candidates: readonly C[];
  now: number;
}): {
  open: C[];
  held: Array<{ taskId: string; agentId: string | null; reason: string }>;
} {
  const held = new Set(
    args.gates
      .filter(
        (gate) => judgeGate(gate, args.states.get(gate.key), args.now).held,
      )
      .map((gate) => gate.key),
  );
  // Spaced gates whose spacing has passed and whose one start this pass is
  // still free.
  const spacingOpen = new Set(
    args.gates
      .filter(
        (gate) =>
          (gate.startSpacingSeconds ?? 0) > 0 &&
          judgeGate(gate, args.states.get(gate.key), args.now).spacedUntil ===
            null,
      )
      .map((gate) => gate.key),
  );
  const open: C[] = [];
  const holds: Array<{
    taskId: string;
    agentId: string | null;
    reason: string;
  }> = [];
  for (const candidate of args.candidates) {
    const governing = args.gates.filter((gate) =>
      gateGoverns(
        gate,
        args.gateLabelIds.get(gate.key) ?? [],
        candidate.labelIds,
      ),
    );
    const holding = governing.find((gate) => held.has(gate.key));
    const spaced = governing.find(
      (gate) =>
        (gate.startSpacingSeconds ?? 0) > 0 && !spacingOpen.has(gate.key),
    );
    if (holding === undefined && spaced === undefined) {
      for (const gate of governing) spacingOpen.delete(gate.key);
      open.push(candidate);
      continue;
    }
    holds.push({
      taskId: candidate.taskId,
      agentId: candidate.assigneeAgentId,
      reason: holding !== undefined ? `gate:${holding.key}` : 'gate_spacing',
    });
  }
  return { open, held: holds };
}

/** The labels of the named projects by lower-cased name: a name a board
 * shows twice in different case, or two boards each show, matches every
 * one. */
export async function labelIdsByName(
  sql: Sql | TransactionSql,
  args: { organizationId: string; projectIds: string[]; names: string[] },
): Promise<Map<string, string[]>> {
  if (args.names.length === 0 || args.projectIds.length === 0) {
    return new Map();
  }
  const rows = await sql<{ id: string; name: string }[]>`
    SELECT id, name FROM app.task_labels
    WHERE org_id = ${args.organizationId}
      AND project_id = ANY(${args.projectIds})
      AND lower(name) = ANY(${args.names.map((name) => name.toLowerCase())})
  `;
  const byName = new Map<string, string[]>();
  for (const row of rows) {
    const key = row.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), row.id]);
  }
  return byName;
}

/** Whether a board's label filter selects a task, as the pass's candidate
 * read does: with `include`, a task carrying one of its labels; with
 * `exclude`, a task carrying none of its; without a filter, every task. A
 * name the board does not show matches nothing. */
export function labelFilterSelects(
  filter: ProjectDispatch['labels'],
  labelIds: ReadonlyMap<string, readonly string[]>,
  taskLabelIds: readonly string[],
): boolean {
  const ids = (names: readonly string[]) =>
    names.flatMap((name) => labelIds.get(name.toLowerCase()) ?? []);
  if (filter?.include !== undefined) {
    const include = ids(filter.include);
    if (!taskLabelIds.some((id) => include.includes(id))) return false;
  }
  if (filter?.exclude !== undefined) {
    const exclude = ids(filter.exclude);
    if (taskLabelIds.some((id) => exclude.includes(id))) return false;
  }
  return true;
}

/** Why a delegated start may not start its agent on a task, by the
 * agent's own project's dispatch: a held gate that governs the task
 * (`held`, its key), or a board the dispatch serves that the source does
 * not take it from (`filtered`): its label filter does not select it
 * (`labels`), or it waits in a ready-work column the source does not take
 * from (`status`). */
export type DispatchStartFence =
  | { kind: 'held'; gate: string }
  | { kind: 'filtered'; by: 'labels' | 'status' }
  | null;

/** Whether a source takes ready work from the column a task is in. Only the
 * ready-work columns (Backlog, To do) are judged: a task already In
 * progress or In review on a served board is work the dispatch's agents
 * carry on (a restart, a repair, a resumption), not ready work it takes, and
 * a closed one is answered by the start's own column rules. `null` is a
 * ready-work column nobody can name (`readyOrigin`): taken only by a source
 * that takes from every ready-work column. */
function sourceTakesColumn(
  statuses: readonly string[],
  status: string | null,
): boolean {
  if (status === null) {
    return DISPATCH_STATUSES.every((ready) => statuses.includes(ready));
  }
  return (
    !(DISPATCH_STATUSES as readonly string[]).includes(status) ||
    statuses.includes(status)
  );
}

/** One line of a task's column trail: a move or the creation. */
export interface ColumnTrailEntry {
  actorType: 'user' | 'agent';
  action: 'status.changed' | 'created';
  fromValue: string | null;
  toValue: string | null;
}

/**
 * The column a task sitting In progress or In review is judged by on a
 * board a dispatch serves: the one a person last put it in, read past the
 * moves an agent, an automation or a mirror made since. Without this, an
 * automation that may move the board's tasks could carry a task the source
 * takes no ready work from (Backlog, say) into In progress and then start
 * the dispatch's agent on it, past the source's columns. A person's own move
 * or Start into In progress is a person's decision and is judged as where
 * it put the task. `trail` comes newest first. The answer is the task's
 * current column when no automated move came after a person's (or nothing
 * at all is recorded), the column the earliest automated move left when a
 * person's move or the creation is read behind it, and `null` — a column
 * nobody chose — for a task an automation or an agent created straight into
 * a column of work, and for a trail of automated moves alone: one longer
 * than the read ({@link COLUMN_TRAIL_LIMIT}), whose person's move or
 * creation lies past it, or one whose creation was never recorded. Where it
 * started is then unknown, and the earliest move read says nothing about
 * it: an automation that flips the task back and forth past the read would
 * otherwise choose its column for it.
 */
export function readyOrigin(
  trail: readonly ColumnTrailEntry[],
  status: string,
): string | null {
  if (trail.length === 0) return status;
  let origin = status;
  for (const entry of trail) {
    if (entry.actorType === 'user') return entry.toValue ?? origin;
    if (entry.action === 'created') {
      return entry.toValue !== null &&
        (DISPATCH_STATUSES as readonly string[]).includes(entry.toValue)
        ? entry.toValue
        : null;
    }
    origin = entry.fromValue ?? origin;
  }
  return null;
}

/** How far back {@link readTaskColumnTrail} reads. */
export const COLUMN_TRAIL_LIMIT = 100;

/** A task's moves and creation, newest first, for {@link readyOrigin}. */
async function readTaskColumnTrail(
  sql: Sql | TransactionSql,
  args: { organizationId: string; taskId: string },
): Promise<ColumnTrailEntry[]> {
  return sql<ColumnTrailEntry[]>`
    SELECT actor_type AS "actorType", action, from_value AS "fromValue",
           to_value AS "toValue"
    FROM app.task_activity
    WHERE task_id = ${args.taskId} AND org_id = ${args.organizationId}
      AND action IN ('status.changed', 'created')
    ORDER BY id DESC
    LIMIT ${COLUMN_TRAIL_LIMIT}
  `;
}

/**
 * The ready-work column (Backlog, To do) a task In progress or In review
 * goes back to when its held retry gives up (TASK-R88), so the dispatch's
 * pass, which takes ready work, can take it again: the column it waited in
 * before it was carried into work ({@link readyOrigin}), or To do when that
 * column is nobody's choice or no ready-work column.
 */
export async function readyColumnToReturnTo(
  sql: Sql | TransactionSql,
  args: { organizationId: string; taskId: string; status: string },
): Promise<(typeof DISPATCH_STATUSES)[number]> {
  const origin = readyOrigin(await readTaskColumnTrail(sql, args), args.status);
  return DISPATCH_STATUSES.find((ready) => ready === origin) ?? 'todo';
}

/**
 * The fences a dispatch puts on work, judged for one start that does not
 * come from its own pass: another agent's `task_start_agent` or an
 * automation's `task.start_agent` step (`delegated-start.ts`). The pass
 * judges both fences on the work it takes (`gateCandidates`, the boards'
 * label filters); without this, a start by any other door went past them.
 *
 * The dispatch is the started agent's own project's, as stored, switched on
 * or off: a gate is declared data and holds whatever the dispatch's switch
 * says, so a switched-off fleet whose freeze holds starts nothing through
 * its agents either. On the dispatch's own board, a gate that governs the
 * task and holds now refuses it. On a board it serves (`sources`), so does
 * the source's label filter when it does not select the task, and its
 * columns when the task waits in a ready-work column (Backlog, To do) the
 * source does not take from; the agent reaches that board only through this
 * dispatch (`dispatch-reach.ts`), so only for the work the dispatch takes.
 * A task In progress or In review there is judged by the column a person
 * last put it in (`task.readyOrigin`, {@link readyOrigin}), so an
 * automation's move into work does not carry it past the source's columns.
 * A standing role's task is neither held nor filtered: its schedule starts
 * it, as the pass never holds it. A project with no dispatch, or one this
 * version cannot read, puts no fence on its agents.
 *
 * This is the pure half, over the dispatch, its gates' states and the
 * labels already read; {@link readDispatchStartFence} reads them.
 */
export function judgeDispatchStartFence(args: {
  config: ProjectDispatch;
  dispatchProjectId: string;
  task: {
    id: string;
    projectId: string;
    status: string;
    labelIds: readonly string[];
    /** The column the source judges on a served board, when it is not the
     * task's own ({@link readyOrigin}); `null` for one nobody chose. */
    readyOrigin?: string | null;
  };
  states: ReadonlyMap<string, GateState>;
  /** The task's board's labels by lower-cased name, for every name the
   * source's filter and the gates name. */
  labelIds: ReadonlyMap<string, readonly string[]>;
  now: number;
}): DispatchStartFence {
  const { config, task } = args;
  if (isStandingRoleTask(config, task.id)) return null;
  if (task.projectId !== args.dispatchProjectId) {
    const source = (config.sources ?? []).find(
      (candidate) => candidate.projectId === task.projectId,
    );
    if (source !== undefined) {
      if (!labelFilterSelects(source.labels, args.labelIds, task.labelIds)) {
        return { kind: 'filtered', by: 'labels' };
      }
      const column =
        task.readyOrigin === undefined ? task.status : task.readyOrigin;
      if (!sourceTakesColumn(sourceStatuses(config, source), column)) {
        return { kind: 'filtered', by: 'status' };
      }
    }
  }
  for (const gate of config.gates ?? []) {
    const gateLabelIds = (gate.labels ?? []).flatMap(
      (name) => args.labelIds.get(name.toLowerCase()) ?? [],
    );
    if (!gateGoverns(gate, gateLabelIds, task.labelIds)) continue;
    if (judgeGate(gate, args.states.get(gate.key), args.now).held) {
      return { kind: 'held', gate: gate.key };
    }
  }
  return null;
}

/** {@link judgeDispatchStartFence} for the dispatch of `dispatchProjectId`,
 * read now: its stored document, its gates' states and the task's board's
 * labels the fences name. */
export async function readDispatchStartFence(
  sql: Sql | TransactionSql,
  args: {
    organizationId: string;
    dispatchProjectId: string;
    task: {
      id: string;
      projectId: string;
      status: string;
      labelIds: readonly string[];
    };
    now?: number;
  },
): Promise<DispatchStartFence> {
  const stored = await readStoredDispatch(
    sql,
    args.organizationId,
    args.dispatchProjectId,
  );
  if (stored === null) return null;
  const { config } = stored;
  const source =
    args.task.projectId === args.dispatchProjectId
      ? undefined
      : (config.sources ?? []).find(
          (candidate) => candidate.projectId === args.task.projectId,
        );
  const gates = config.gates ?? [];
  if (source === undefined && gates.length === 0) return null;
  const names = [
    ...(source?.labels?.include ?? []),
    ...(source?.labels?.exclude ?? []),
    ...gates.flatMap((gate) => gate.labels ?? []),
  ];
  const states =
    gates.length === 0
      ? new Map<string, GateState>()
      : await readGateStates(sql, args.dispatchProjectId);
  const labelIds = await labelIdsByName(sql, {
    organizationId: args.organizationId,
    projectIds: [args.task.projectId],
    names,
  });
  const origin =
    source !== undefined &&
    (args.task.status === 'in_progress' || args.task.status === 'in_review')
      ? readyOrigin(
          await readTaskColumnTrail(sql, {
            organizationId: args.organizationId,
            taskId: args.task.id,
          }),
          args.task.status,
        )
      : undefined;
  return judgeDispatchStartFence({
    config,
    dispatchProjectId: args.dispatchProjectId,
    task: {
      ...args.task,
      ...(origin !== undefined ? { readyOrigin: origin } : {}),
    },
    states,
    labelIds,
    now: args.now ?? Date.now(),
  });
}

/** The gates naming labels of every dispatch whose gates reach a board —
 * the board's own project's and those that list it among their sources,
 * switched on or off, as {@link judgeDispatchStartFence} asks the started
 * agent's — each with its dispatch's gate states. */
async function labelGatesReachingBoard(
  sql: Sql | TransactionSql,
  args: { organizationId: string; projectId: string },
): Promise<
  Array<{ gates: ProjectDispatchGate[]; states: Map<string, GateState> }>
> {
  const rows = await sql<{ projectId: string; config: unknown }[]>`
    SELECT d.project_id AS "projectId", d.config
    FROM app.project_dispatch d
    WHERE d.org_id = ${args.organizationId}
      AND jsonb_array_length(coalesce(d.config -> 'gates', '[]'::jsonb)) > 0
      AND (d.project_id = ${args.projectId}
        OR d.config -> 'sources' @> ${sql.json([{ projectId: args.projectId }])})
    ORDER BY d.project_id
  `;
  const reaching: Array<{
    gates: ProjectDispatchGate[];
    states: Map<string, GateState>;
  }> = [];
  for (const row of rows) {
    const parsed = storedProjectDispatchSchema.safeParse(row.config);
    if (!parsed.success) continue;
    const gates = (parsed.data.gates ?? []).filter(
      (gate) => gate.labels !== undefined,
    );
    if (gates.length === 0) continue;
    reaching.push({ gates, states: await readGateStates(sql, row.projectId) });
  }
  return reaching;
}

/**
 * The gate a label removal would dodge: a gate that holds now and governs a
 * task by one of its labels (`labels` on the gate), which the task wears
 * before the change and would no longer wear after it. Every dispatch whose
 * gates reach the task's board is asked ({@link labelGatesReachingBoard}),
 * since any of them may start work on it. Agents and automations change a
 * task's labels through the external-ref upsert (`external-ref.ts`); a label
 * a held gate governs stays on the task until the gate opens, so a run
 * cannot slip its own work, or another task, out from under a freeze by
 * taking the label off. A person's edit of a task is never refused here.
 * Answers the gate's key, or null.
 */
export async function heldGateDodgedByLabelRemoval(
  sql: Sql | TransactionSql,
  args: {
    organizationId: string;
    projectId: string;
    fromLabelIds: readonly string[];
    toLabelIds: readonly string[];
    now?: number;
  },
): Promise<string | null> {
  const removed = args.fromLabelIds.filter(
    (id) => !args.toLabelIds.includes(id),
  );
  if (removed.length === 0) return null;
  const now = args.now ?? Date.now();
  for (const { gates, states } of await labelGatesReachingBoard(sql, args)) {
    const labelIds = await labelIdsByName(sql, {
      organizationId: args.organizationId,
      projectIds: [args.projectId],
      names: gates.flatMap((gate) => gate.labels ?? []),
    });
    for (const gate of gates) {
      const gateLabelIds = (gate.labels ?? []).flatMap(
        (name) => labelIds.get(name.toLowerCase()) ?? [],
      );
      if (
        gateGoverns(gate, gateLabelIds, args.fromLabelIds) &&
        !gateGoverns(gate, gateLabelIds, args.toLabelIds) &&
        judgeGate(gate, states.get(gate.key), now).held
      ) {
        return gate.key;
      }
    }
  }
  return null;
}

/**
 * The gate a label's rename or deletion would release tasks from: a gate
 * that holds now and names the label (a gate names its labels by name,
 * whatever their case), of a dispatch whose gates reach the label's board.
 * A rename to a name the same gate also names (a respelling in another
 * case, say) releases nothing. Renaming or deleting the label would carry
 * every task wearing it out from under the gate at once, and the gate
 * cannot be kept governing them without rewriting the dispatch's declared
 * document; so while it holds, the label keeps its name and stays (TASK-R88).
 * Answers the gate's key, or null.
 */
export async function heldGateNamingLabel(
  sql: Sql | TransactionSql,
  args: {
    organizationId: string;
    projectId: string;
    name: string;
    /** The label's new name, for a rename. */
    renamedTo?: string;
    now?: number;
  },
): Promise<string | null> {
  const now = args.now ?? Date.now();
  const names = (gate: ProjectDispatchGate) =>
    (gate.labels ?? []).map((name) => name.toLowerCase());
  for (const { gates, states } of await labelGatesReachingBoard(sql, args)) {
    for (const gate of gates) {
      if (!names(gate).includes(args.name.toLowerCase())) continue;
      if (
        args.renamedTo !== undefined &&
        names(gate).includes(args.renamedTo.toLowerCase())
      ) {
        continue;
      }
      if (judgeGate(gate, states.get(gate.key), now).held) return gate.key;
    }
  }
  return null;
}

export async function readGateStates(
  sql: Sql | TransactionSql,
  projectId: string,
): Promise<Map<string, GateState>> {
  const rows = await sql<(GateState & { key: string })[]>`
    SELECT gate_key AS key, held, value, reason,
           reported_at_ms::float8 AS "reportedAt",
           reported_by AS "reportedBy",
           last_start_at_ms::float8 AS "lastStartAt"
    FROM app.project_dispatch_gates
    WHERE project_id = ${projectId}
  `;
  return new Map(rows.map(({ key, ...state }) => [key, state]));
}

/** Record that dispatch started work these gates govern, for their spacing. */
export async function noteGatedStart(
  sql: Sql | TransactionSql,
  args: {
    organizationId: string;
    projectId: string;
    keys: readonly string[];
    at: number;
  },
): Promise<void> {
  if (args.keys.length === 0) return;
  await sql`
    INSERT INTO app.project_dispatch_gates (
      project_id, gate_key, org_id, last_start_at_ms, updated_at_ms
    )
    SELECT ${args.projectId}, key, ${args.organizationId}, ${args.at}, ${args.at}
    FROM unnest(${[...args.keys]}::text[]) AS key
    ON CONFLICT (project_id, gate_key) DO UPDATE SET
      last_start_at_ms = EXCLUDED.last_start_at_ms,
      updated_at_ms = EXCLUDED.updated_at_ms
  `;
}

/**
 * Record a report on one of a project's gates. Who may report: who may
 * edit the project (an external system reports with an API key whose holder
 * may). The gate must be declared by the project's dispatch. A report that
 * opens a gate asks for a pass at once, so the work it held starts without
 * waiting for the minute scan.
 */
export async function reportDispatchGate(
  tx: TransactionSql,
  auth: ProjectAuthContext,
  args: {
    projectId: string;
    key: string;
    report: DispatchGateReport;
    reporter: string;
    /** The door already checked that the reporter may edit the project. */
    access: 'checked' | 'administer';
    now?: number;
  },
): Promise<{ held: boolean; changed: boolean }> {
  const now = args.now ?? Date.now();
  const project = await loadProjectOrThrow(tx, args.projectId);
  if (args.access === 'administer') assertProjectAdministrable(project, auth);
  assertProjectActive(project);
  const stored = await readStoredDispatch(
    tx,
    auth.organizationId,
    args.projectId,
  );
  const gate = stored?.config.gates?.find((entry) => entry.key === args.key);
  if (gate === undefined) {
    throw new TaskError(
      'DISPATCH_GATE_UNKNOWN',
      "The project's dispatch declares no gate of that key.",
      404,
    );
  }
  const previous = await tx<{ held: boolean }[]>`
    SELECT held FROM app.project_dispatch_gates
    WHERE project_id = ${args.projectId} AND gate_key = ${args.key}
    FOR UPDATE
  `;
  const previouslyHeld = previous[0]?.held ?? false;
  const applied = applyGateReport(gate, previouslyHeld, args.report);
  if ('refused' in applied) {
    throw new TaskError(
      'DISPATCH_GATE_VALUE_UNJUDGED',
      'This gate judges no values: report a state, or give the gate a holdAt.',
      400,
    );
  }
  const value = 'value' in args.report ? args.report.value : null;
  await tx`
    INSERT INTO app.project_dispatch_gates (
      project_id, gate_key, org_id, held, value, reason, reported_at_ms,
      reported_by, updated_at_ms
    ) VALUES (
      ${args.projectId}, ${args.key}, ${auth.organizationId}, ${applied.held},
      ${value}, ${args.report.reason ?? null}, ${now}, ${args.reporter}, ${now}
    )
    ON CONFLICT (project_id, gate_key) DO UPDATE SET
      held = EXCLUDED.held,
      value = EXCLUDED.value,
      reason = EXCLUDED.reason,
      reported_at_ms = EXCLUDED.reported_at_ms,
      reported_by = EXCLUDED.reported_by,
      updated_at_ms = EXCLUDED.updated_at_ms
  `;
  const changed = previous.length === 0 || previouslyHeld !== applied.held;
  if (!applied.held && stored?.config.enabled === true) {
    await requestDispatchPassInTx(tx, {
      organizationId: auth.organizationId,
      projectId: args.projectId,
      trigger: 'gate',
    });
  }
  return { held: applied.held, changed };
}
