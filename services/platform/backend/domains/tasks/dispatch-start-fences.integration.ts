/**
 * Real PostgreSQL proof that a start no dispatch pass made honours the
 * fences of the started agent's dispatch (`readDispatchStartFence`,
 * TASK-R88): Fleet's dispatch serves Operations, whose source takes only
 * tasks labelled `repo:ops`, and its gate `live-config-lock` governs that
 * label on every board. A manager agent's `task_start_agent` and an
 * automation's `task.start_agent` step, both through the real
 * `startDelegatedAgentRun`, are held while the gate holds and refused on an
 * Operations task the source does not take, writing nothing; a standing
 * role's task starts under the held gate, and the gate's opening lets the
 * held start through. A manager's review batch is held before it is
 * admitted; an Operations task in a column the source takes no ready work
 * from is refused; and the automatic retry of a run the Lead started is
 * held once the gate holds again, starting nothing and spending none of
 * the task's budget, and starts the task once the gate opens. An
 * automation's move of a Backlog task into In progress does not carry it
 * past the source's columns, nor do automated flips past the column trail's
 * read; an agent cannot take off the label a held gate governs a task by,
 * and nobody renames or deletes it while the gate holds. Every turn and pass the two projects enqueue is held
 * (`holdAgentJobs`), so nothing launches.
 */
import { randomUUID } from 'node:crypto';

import { transactSerializable } from '@tale/shared/db/serializable';
import type { ProjectDispatch } from '@tale/shared/schemas/project-dispatch';
import type { Sql, TransactionSql } from 'postgres';

import { createTaskList } from '../../jobs/task-list.ts';
import type { ProjectAuthContext } from '../projects/service.ts';
import {
  describeRuns,
  failNewestRunAndRetry,
  fixtures,
  holdAgentJobs,
  runsOf,
  type LaneCtx,
  type Recorder,
} from './delegated-start.integration.ts';
import {
  startDelegatedAgentRun,
  type DelegatedAgentStart,
} from './delegated-start.ts';
import { saveProjectDispatch } from './dispatch-config.ts';
import { COLUMN_TRAIL_LIMIT, reportDispatchGate } from './dispatch-gates.ts';
import { TaskError } from './errors.ts';
import { upsertTaskByExternalRef } from './external-ref.ts';
import {
  agentUpdateTaskStatusTrusted,
  deleteTaskLabel,
  loadTaskOrThrow,
  renameTaskLabel,
} from './service.ts';

export async function checkDelegatedStartFences(
  sql: Sql,
  ctx: LaneCtx,
  record: Recorder,
): Promise<void> {
  const { orgId, userId } = ctx;
  const fx = fixtures(sql, ctx);
  const { suffix, now } = fx;
  const fleet = randomUUID();
  const operations = randomUUID();
  const lead = randomUUID();
  const triage = randomUUID();
  const coder = randomUUID();
  const release = await holdAgentJobs(
    sql,
    `fences_${suffix}`,
    [fleet, operations],
    {
      extraQueues: ['tasks.dispatch_project', 'task.agent_park_wake'],
    },
  );
  const owner: ProjectAuthContext = {
    organizationId: orgId,
    userId,
    role: 'owner',
    teamIds: [],
  };
  const label = async (projectId: string): Promise<string> => {
    const id = randomUUID();
    await sql`
      INSERT INTO app.task_labels (id, org_id, project_id, name, color,
        created_by, created_at_ms, updated_at_ms)
      VALUES (${id}, ${orgId}, ${projectId}, 'repo:ops', '#64748b', ${userId},
        ${now}, ${now})
    `;
    return id;
  };
  const labelled = async (taskId: string, labelId: string) => {
    await sql`
      UPDATE app.tasks SET label_ids = ${[labelId]}::text[] WHERE id = ${taskId}
    `;
  };
  /** A live run of a manager agent, started by the owner: what the tool
   * door finds for the manager's session. */
  const liveRun = async (agentId: string, taskId: string): Promise<string> => {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO app.project_agent_runs (
        org_id, project_id, task_id, agent_id, exec_id, session_id, status,
        harness, model, trigger, started_by, started_at_ms, launched_at_ms,
        deadline_at_ms, updated_at_ms
      ) VALUES (
        ${orgId}, ${fleet}, ${taskId}, ${agentId},
        ${`exec-${randomUUID().slice(0, 12)}`}, ${`pa-${agentId}`}, 'running',
        'claude-code', 'itest-model', 'manual', ${userId},
        ${Date.now() - 2_000}, ${Date.now() - 1_000},
        ${Date.now() + 3_600_000}, ${Date.now()}
      ) RETURNING id
    `;
    return rows[0]?.id ?? '';
  };
  const report = (state: 'hold' | 'open') =>
    transactSerializable(sql, (tx) =>
      reportDispatchGate(tx, owner, {
        projectId: fleet,
        key: 'live-config-lock',
        report: { state, reason: 'itest: a live configuration sequence' },
        reporter: `user:${userId}`,
        access: 'administer',
      }),
    );
  /** What a start answered, or the code it was refused with. */
  const attempt = async (
    start: () => Promise<DelegatedAgentStart>,
  ): Promise<DelegatedAgentStart | { refused: string }> => {
    try {
      return await start();
    } catch (error) {
      if (error instanceof TaskError) return { refused: error.code };
      throw error;
    }
  };
  /** The task's assignee and runs: what a refused start must leave alone. */
  const untouched = async (taskId: string) => {
    const task = await loadTaskOrThrow(sql, taskId, orgId);
    return task.assigneeId === null && (await runsOf(sql, taskId)).length === 0;
  };
  try {
    await fx.insertProject(fleet, 'Fleet');
    await fx.insertProject(operations, 'Operations');
    await fx.insertAgent(lead, fleet, 'Lead');
    await fx.insertAgent(triage, fleet, 'Triage');
    await fx.insertAgent(coder, fleet, 'Coder');
    const fleetLabel = await label(fleet);
    const opsLabel = await label(operations);
    const leadTask = await fx.insertTask({
      projectId: fleet,
      title: 'Lead role',
      status: 'in_progress',
      agentId: lead,
    });
    const triageTask = await fx.insertTask({
      projectId: fleet,
      title: 'Triage role',
      status: 'in_progress',
      agentId: triage,
    });
    const decide = await fx.insertTask({
      projectId: fleet,
      title: 'Decide',
      agentId: lead,
    });
    await labelled(decide, fleetLabel);
    const fleetWork = await fx.insertTask({
      projectId: fleet,
      title: 'Rotate the runner token',
    });
    await labelled(fleetWork, fleetLabel);
    const opsWork = await fx.insertTask({
      projectId: operations,
      title: 'Bump the pinned release',
    });
    await labelled(opsWork, opsLabel);
    const opsUnlabelled = await fx.insertTask({
      projectId: operations,
      title: 'Filed without its label',
    });
    const opsBacklog = await fx.insertTask({
      projectId: operations,
      title: 'Parked in the backlog',
      status: 'backlog',
    });
    await labelled(opsBacklog, opsLabel);

    const dispatch: ProjectDispatch = {
      enabled: true,
      agents: [coder],
      maxConcurrentRuns: 2,
      statuses: ['todo'],
      assignment: 'assigned',
      sources: [{ projectId: operations, labels: { include: ['repo:ops'] } }],
      gates: [{ key: 'live-config-lock', labels: ['repo:ops'] }],
      standingRoles: [
        {
          key: 'lead',
          taskId: decide,
          agentId: lead,
          cron: '0 0 1 1 *',
          timezone: 'UTC',
        },
      ],
    };
    await transactSerializable(sql, (tx) =>
      saveProjectDispatch(tx, owner, {
        projectId: fleet,
        dispatch,
        expectedHash: null,
      }),
    );
    const leadRun = await liveRun(lead, leadTask);
    const triageRun = await liveRun(triage, triageTask);
    /** The Lead's `task_start_agent`, as the tool door runs it. */
    const leadStarts = (taskId: string, agentId: string) =>
      transactSerializable(sql, (tx) =>
        startDelegatedAgentRun(tx, {
          organizationId: orgId,
          scopeProjectIds: [fleet],
          taskId,
          startedBy: userId,
          via: { kind: 'agent', runId: leadRun, agentId: lead },
          agentId,
        }),
      );
    /** A step of an automation bound to Operations. */
    const stepStarts = (taskId: string) =>
      transactSerializable(sql, (tx) =>
        startDelegatedAgentRun(tx, {
          organizationId: orgId,
          scopeProjectIds: [operations],
          taskId,
          startedBy: userId,
          via: {
            kind: 'automation',
            runId: randomUUID(),
            nodeId: 'start',
            automation: `itest/fences-${suffix}`,
          },
          agentId: coder,
        }),
      );

    // 1. The gate holds: an agent's start on the dispatch's own board, and
    // an automation's on the board it serves, answer `held` and write
    // nothing.
    await report('hold');
    const heldOwn = await attempt(() => leadStarts(fleetWork, coder));
    const heldServed = await attempt(() => stepStarts(opsWork));
    record(
      "dispatch fences: a held gate of the started agent's dispatch holds an agent's and an automation's start, on its own board and on one it serves [TASK-R88]",
      'outcome' in heldOwn &&
        heldOwn.outcome === 'held' &&
        heldOwn.gate === 'live-config-lock' &&
        'outcome' in heldServed &&
        heldServed.outcome === 'held' &&
        heldServed.gate === 'live-config-lock' &&
        (await untouched(fleetWork)) &&
        (await untouched(opsWork)),
      `own=${JSON.stringify(heldOwn)} served=${JSON.stringify(heldServed)}`,
    );

    // 2. A task on the served board that the source does not take is
    // refused, whatever the gate says, and nothing is written.
    const filtered = await attempt(() => stepStarts(opsUnlabelled));
    record(
      "dispatch fences: a served board's task the source's label filter does not take is refused [TASK-R88]",
      'refused' in filtered &&
        filtered.refused === 'AGENT_START_FORBIDDEN' &&
        (await untouched(opsUnlabelled)),
      `filtered=${JSON.stringify(filtered)}`,
    );

    // 2b. So is one the source's label filter takes, waiting in a column the
    // source takes no ready work from (it takes To do only).
    const column = await attempt(() => stepStarts(opsBacklog));
    record(
      "dispatch fences: a served board's task in a ready-work column the source does not take from is refused [TASK-R88]",
      'refused' in column &&
        column.refused === 'AGENT_START_FORBIDDEN' &&
        (await untouched(opsBacklog)),
      `column=${JSON.stringify(column)}`,
    );

    // 2c. A manager's review batch on a task the gate governs is held
    // before anything is admitted: no batch row, no run. A review batch
    // needs the manager's current grant and live workspace.
    await sql`
      UPDATE app.project_agents
      SET tools = array_append(tools, 'task_start_agent')
      WHERE id = ${lead}
    `;
    await sql`
      INSERT INTO app.sandbox_sessions (org_id, session_id, status,
        owner_type, owner_id, created_by, created_at_ms, expires_at_ms)
      VALUES (${orgId}, ${`pa-${lead}`}, 'active', 'project_agent', ${lead},
        'itest:fences', ${now}, ${Date.now() + 3_600_000})
    `;
    const batchRequestId = randomUUID();
    const batch = await attempt(() =>
      transactSerializable(sql, (tx) =>
        startDelegatedAgentRun(tx, {
          organizationId: orgId,
          scopeProjectIds: [fleet],
          taskId: fleetWork,
          startedBy: userId,
          via: { kind: 'agent', runId: leadRun, agentId: lead },
          agentId: coder,
          moveToInProgress: false,
          reviewBatch: {
            operation: 'start_batch',
            requestId: batchRequestId,
            contextTaskId: fleetWork,
            targets: [
              {
                taskId: opsWork,
                expected: {
                  approvalId: randomUUID(),
                  runId: randomUUID(),
                  evidenceRevision: 'a'.repeat(64),
                },
              },
            ],
          },
        }),
      ),
    );
    const batches = await sql<{ id: string }[]>`
      SELECT id FROM app.task_review_batches WHERE request_id = ${batchRequestId}
    `;
    record(
      'dispatch fences: a held gate holds a review batch before it is admitted [TASK-R88]',
      'outcome' in batch &&
        batch.outcome === 'held' &&
        batch.gate === 'live-config-lock' &&
        batches.length === 0 &&
        (await untouched(fleetWork)),
      `batch=${JSON.stringify(batch)} admitted=${batches.length}`,
    );

    // 3. A standing role's task is never held by a gate.
    const role = await transactSerializable(sql, (tx) =>
      startDelegatedAgentRun(tx, {
        organizationId: orgId,
        scopeProjectIds: [fleet],
        taskId: decide,
        startedBy: userId,
        via: { kind: 'agent', runId: triageRun, agentId: triage },
      }),
    );
    record(
      "dispatch fences: a standing role's task starts while a gate that governs its label holds [TASK-R88]",
      role.outcome === 'started' && role.agentId === lead,
      `role=${JSON.stringify(role)}`,
    );

    // 4. The gate opens: the same start goes ahead.
    await report('open');
    const opened = await attempt(() => leadStarts(fleetWork, coder));
    const openedTask = await loadTaskOrThrow(sql, fleetWork, orgId);
    record(
      'dispatch fences: once the gate opens, the start it held goes ahead [TASK-R88]',
      'outcome' in opened &&
        opened.outcome === 'started' &&
        openedTask.assigneeId === coder &&
        (await runsOf(sql, fleetWork)).length === 1,
      `opened=${JSON.stringify(opened)}`,
    );

    // 5. The gate holds again and the Coder's run fails: its automatic
    // retry is held — no run is started, the hour's automated starts are
    // not spent, and the task's timeline says which gate held it.
    await report('hold');
    const retrySkips: string[] = [];
    await failNewestRunAndRetry(sql, fleetWork, retrySkips);
    const afterRetry = await runsOf(sql, fleetWork);
    const heldNotes = await sql<{ toValue: string; gate: string | null }[]>`
      SELECT to_value AS "toValue", context ->> 'gate' AS gate
      FROM app.task_activity
      WHERE task_id = ${fleetWork} AND action = 'agent_run.refused'
    `;
    record(
      'dispatch fences: a held gate holds the automatic retry of a run an agent started, starting nothing and spending no budget [TASK-R88]',
      retrySkips.join(',') === 'dispatch_gate_held' &&
        afterRetry.length === 1 &&
        afterRetry[0]?.status === 'failed' &&
        heldNotes.length === 1 &&
        heldNotes[0]?.toValue === 'dispatch_gate_held' &&
        heldNotes[0].gate === 'live-config-lock',
      `skips=${retrySkips.join(',') || 'none'} runs=${describeRuns(afterRetry)} notes=${JSON.stringify(heldNotes)}`,
    );

    // 6. The gate opens: the held retry, still armed, starts the task again
    // on its next check — no person and no dispatch pass needed, though the
    // task sits In progress, where the pass never takes work from.
    const armed = await sql<{ armed: number | null; refused: number | null }[]>`
      SELECT auto_retry_armed_at_ms::float8 AS armed,
             auto_retry_refused_at_ms::float8 AS refused
      FROM app.project_agent_runs WHERE id = ${afterRetry[0]?.id ?? ''}
    `;
    const rechecks = await sql<{ data: unknown }[]>`
      SELECT data FROM pgboss.job
      WHERE name = 'task.agent_retry'
        AND data ->> 'expectedRunId' = ${afterRetry[0]?.id ?? ''}
        AND (data ->> 'gateHeldChecks')::int = 1
    `;
    await report('open');
    const reopenSkips: string[] = [];
    const retryWorker = createTaskList({ sql })['task.agent_retry'];
    const log = console.log;
    console.log = (...args: unknown[]) => {
      const match = /auto-retry skipped: (\S+)/.exec(
        args.map(String).join(' '),
      );
      if (match?.[1] !== undefined) reopenSkips.push(match[1]);
      else log(...args);
    };
    try {
      for (const job of rechecks) await retryWorker?.(job.data);
    } finally {
      console.log = log;
    }
    const afterOpen = await runsOf(sql, fleetWork);
    record(
      'dispatch fences: a retry a gate held stays armed and starts the task again once the gate opens, without a person [TASK-R88]',
      armed[0]?.armed !== null &&
        armed[0]?.refused === null &&
        rechecks.length === 1 &&
        reopenSkips.length === 0 &&
        afterOpen.length === 2 &&
        afterOpen[1]?.trigger === 'auto_retry',
      `armed=${JSON.stringify(armed)} rechecks=${rechecks.length} skips=${reopenSkips.join(',') || 'none'} runs=${describeRuns(afterOpen)}`,
    );

    // 7. An automation carries the Backlog task into In progress, then
    // starts the Coder on it: the source takes no Backlog work, and the
    // move does not change that.
    await transactSerializable(sql, (tx) =>
      agentUpdateTaskStatusTrusted(tx, {
        organizationId: orgId,
        actorId: 'workflow',
        taskId: opsBacklog,
        status: 'in_progress',
      }),
    );
    const carried = await attempt(() => stepStarts(opsBacklog));
    record(
      "dispatch fences: an automation's move into In progress does not carry a task past the source's columns [TASK-R88]",
      'refused' in carried &&
        carried.refused === 'AGENT_START_FORBIDDEN' &&
        (await runsOf(sql, opsBacklog)).length === 0,
      `carried=${JSON.stringify(carried)}`,
    );

    // 7b. A person files a task in Backlog; an automation carries it into
    // In progress, then flips it between To do and In progress more often
    // than the column trail is read. The person's Backlog lies past the
    // read, and no flip stands in for it: the column is nobody's choice,
    // and a source that takes To do alone does not take the task.
    const flipped = await fx.insertTask({
      projectId: operations,
      title: 'Flipped past the trail',
      status: 'backlog',
    });
    await labelled(flipped, opsLabel);
    await sql`
      INSERT INTO app.task_activity (org_id, task_id, project_id, actor_type,
        actor_id, action, from_value, to_value, created_at_ms)
      VALUES (${orgId}, ${flipped}, ${operations}, 'user', ${userId},
        'created', NULL, 'backlog', ${now})
    `;
    await transactSerializable(sql, (tx) =>
      agentUpdateTaskStatusTrusted(tx, {
        organizationId: orgId,
        actorId: 'workflow',
        taskId: flipped,
        status: 'in_progress',
      }),
    );
    for (let flip = 0; flip < COLUMN_TRAIL_LIMIT + 2; flip++) {
      const [from, to] =
        flip % 2 === 0 ? ['in_progress', 'todo'] : ['todo', 'in_progress'];
      await sql`
        INSERT INTO app.task_activity (org_id, task_id, project_id,
          actor_type, actor_id, action, from_value, to_value, created_at_ms)
        VALUES (${orgId}, ${flipped}, ${operations}, 'agent', 'workflow',
          'status.changed', ${from}, ${to}, ${now})
      `;
    }
    const flippedStart = await attempt(() => stepStarts(flipped));
    record(
      "dispatch fences: automated flips past the column trail's read do not choose a served-board task's column [TASK-R88]",
      'refused' in flippedStart &&
        flippedStart.refused === 'AGENT_START_FORBIDDEN' &&
        (await runsOf(sql, flipped)).length === 0,
      `flipped=${JSON.stringify(flippedStart)}`,
    );

    // 8. While the gate holds, an agent cannot take off the label it
    // governs a task by.
    const imported = await transactSerializable(sql, (tx) =>
      upsertTaskByExternalRef(tx, {
        organizationId: orgId,
        actorId: userId,
        projectId: operations,
        externalSystem: 'itest',
        externalId: `fences-${suffix}`,
        title: 'Imported with its label',
        labels: ['repo:ops'],
        creatorType: 'user',
        dedupeScope: 'project',
      }),
    );
    await report('hold');
    const dodge = await transactSerializable(sql, (tx) =>
      upsertTaskByExternalRef(tx, {
        organizationId: orgId,
        actorId: coder,
        projectId: operations,
        externalSystem: 'itest',
        externalId: `fences-${suffix}`,
        title: 'Imported with its label',
        labels: [],
        dedupeScope: 'project',
      }),
    ).then(
      () => 'written',
      (error: unknown) => {
        if (error instanceof TaskError) return error.code;
        throw error;
      },
    );
    const kept = await loadTaskOrThrow(sql, imported.taskId ?? '', orgId);
    record(
      'dispatch fences: an agent cannot take off a label a held gate governs the task by [TASK-R88]',
      dodge === 'TASK_LABEL_GATE_HELD' && kept.labelIds.includes(opsLabel),
      `dodge=${JSON.stringify(dodge)} labels=${JSON.stringify(kept.labelIds)}`,
    );

    // 9. Nor can anyone rename the label, or delete it off the tasks that
    // wear it, while the gate holds: either would release every one of
    // them at once. A respelling the gate still names goes through.
    const labelChange = (change: (tx: TransactionSql) => Promise<void>) =>
      transactSerializable(sql, change).then(
        () => 'written',
        (error: unknown) => {
          if (error instanceof TaskError) return error.code;
          throw error;
        },
      );
    const renamed = await labelChange((tx) =>
      renameTaskLabel(tx, owner, { labelId: opsLabel, name: 'repo:ops-old' }),
    );
    const deleted = await labelChange((tx) =>
      deleteTaskLabel(tx, owner, { labelId: opsLabel, detach: true }),
    );
    const respelled = await labelChange((tx) =>
      renameTaskLabel(tx, owner, { labelId: opsLabel, name: 'Repo:Ops' }),
    );
    const labelRow = await sql<{ name: string }[]>`
      SELECT name FROM app.task_labels WHERE id = ${opsLabel}
    `;
    const stillWorn = await loadTaskOrThrow(sql, opsWork, orgId);
    record(
      'dispatch fences: a label a held gate names keeps its name and stays on its tasks [TASK-R88]',
      renamed === 'TASK_LABEL_GATE_HELD' &&
        deleted === 'TASK_LABEL_GATE_HELD' &&
        respelled === 'written' &&
        labelRow[0]?.name === 'Repo:Ops' &&
        stillWorn.labelIds.includes(opsLabel),
      `renamed=${renamed} deleted=${deleted} respelled=${respelled} name=${labelRow[0]?.name ?? 'gone'}`,
    );

    // 10. Once the gate opens, the rename goes ahead.
    await report('open');
    const renamedOpen = await labelChange((tx) =>
      renameTaskLabel(tx, owner, { labelId: opsLabel, name: 'repo:ops-old' }),
    );
    record(
      'dispatch fences: once the gate opens, the label can be renamed [TASK-R88]',
      renamedOpen === 'written',
      `renamed=${renamedOpen}`,
    );
  } finally {
    await release();
    await sql`
      DELETE FROM app.sandbox_sessions
      WHERE org_id = ${orgId} AND session_id = ${`pa-${lead}`}
    `;
    await sql`
      DELETE FROM app.project_dispatch_gates WHERE project_id = ${fleet}
    `;
    await sql`DELETE FROM app.project_dispatch WHERE project_id = ${fleet}`;
    await sql`
      DELETE FROM app.projects WHERE id IN (${fleet}, ${operations})
    `;
    await fx.teardownUsers();
  }
}
