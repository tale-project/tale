/**
 * Real PostgreSQL proof of which starts of a standing role's task go on in its
 * last conversation and which begin a new one (`beginsRoleWork`). Every start
 * comes through its own door: the role's occurrence through a dispatch pass,
 * another agent's start and its answer to a question through
 * `startDelegatedAgentRun`, the automatic retry through its worker. The turn
 * host is played by what it writes on a run's row once the harness has named
 * its conversation; the plan each start would launch with is then read as the
 * turn job reads it (`resolveTaskKickStartArgs`). The jobs of the lane's
 * project are held a day ahead (`holdAgentJobs`), so nothing launches.
 */
import { randomUUID } from 'node:crypto';

import { transactSerializable } from '@tale/shared/db/serializable';
import type { ProjectDispatch } from '@tale/shared/schemas/project-dispatch';
import type { Sql } from 'postgres';

import type { ProjectAuthContext } from '../projects/service.ts';
import { completeAgentRunInTx } from './agent-run-completion.ts';
import {
  cancelAgentRunInTx,
  kickAgentRun,
  type TaskAgentRunTrigger,
} from './agent-runs.ts';
import {
  describeRuns,
  failNewestRunAndRetry,
  fixtures,
  holdAgentJobs,
  runsOf,
  type LaneCtx,
  type Recorder,
  type RunRow,
} from './delegated-start.integration.ts';
import { startDelegatedAgentRun } from './delegated-start.ts';
import { saveProjectDispatch } from './dispatch-config.ts';
import { runDispatchPass } from './dispatch-pass.ts';
import {
  resolveTaskKickStartArgs,
  type TaskKickStartPlanArgs,
} from './kick-plan.ts';

export async function checkStandingRoleConversations(
  sql: Sql,
  ctx: LaneCtx,
  record: Recorder,
): Promise<void> {
  const { orgId, userId } = ctx;
  const fx = fixtures(sql, ctx);
  const projectId = randomUUID();
  const reviewer = randomUUID();
  const manager = randomUUID();
  const release = await holdAgentJobs(
    sql,
    `role_talk_${fx.suffix}`,
    [projectId],
    { extraQueues: ['tasks.dispatch_project', 'task.agent_park_wake'] },
  );
  const owner: ProjectAuthContext = {
    organizationId: orgId,
    userId,
    role: 'owner',
    teamIds: [],
  };
  /** When the reviewer's workspace was made: what binds a conversation. */
  const workspaceMadeAt = fx.now - 3 * 3_600_000;

  const newest = async (taskId: string): Promise<RunRow> => {
    const run = (await runsOf(sql, taskId)).at(-1);
    if (run === undefined) throw new Error('itest: the start left no run');
    return run;
  };
  /** The plan the task's queued run would launch with. */
  const planOf = async (taskId: string): Promise<TaskKickStartPlanArgs> => {
    const run = await newest(taskId);
    return resolveTaskKickStartArgs(sql, {
      organizationId: orgId,
      taskId,
      agentId: run.agentId,
      harness: 'claude-code',
      sessionId: run.sessionId,
    });
  };
  /** The harness of the task's newest run named this conversation. The runs
   * of the task are dated two hours back with it, so that the limit of three
   * automated starts an hour does not end the lane. */
  const converses = async (taskId: string, conversation: string) => {
    const run = await newest(taskId);
    await sql`
      UPDATE app.project_agent_runs SET
        agent_session_id = ${conversation},
        session_created_at_ms = ${workspaceMadeAt},
        launched_at_ms = ${Date.now()}
      WHERE id = ${run.id}
    `;
    await ageRuns(taskId);
  };
  const ageRuns = (taskId: string) => sql`
    UPDATE app.project_agent_runs
    SET started_at_ms = started_at_ms - ${2 * 3_600_000}
    WHERE task_id = ${taskId}
  `;
  /** The run's own end: its report, and the card at In review. */
  const reports = async (taskId: string, report: string) => {
    const run = await newest(taskId);
    const done = await transactSerializable(sql, (tx) =>
      completeAgentRunInTx(tx, {
        organizationId: orgId,
        taskId,
        agentId: run.agentId,
        execId: run.execId,
        runId: run.id,
        resultText: report,
        body: report,
        files: [],
      }),
    );
    if (!done) throw new Error('itest: the run could not be completed');
    return run.id;
  };
  const kick = (taskId: string, trigger: TaskAgentRunTrigger) =>
    sql.begin((tx) =>
      kickAgentRun(tx, {
        organizationId: orgId,
        projectId,
        taskId,
        agentId: reviewer,
        harness: 'claude-code',
        model: 'itest-model',
        startedBy: userId,
        trigger,
      }),
    );
  const cancelNewest = async (taskId: string) => {
    const run = await newest(taskId);
    await sql.begin((tx) =>
      cancelAgentRunInTx(tx, {
        organizationId: orgId,
        runId: run.id,
        taskId,
      }),
    );
  };

  try {
    await fx.insertProject(projectId, 'Standing role conversations');
    await fx.insertAgent(reviewer, projectId, 'Reviewer');
    await fx.insertAgent(manager, projectId, 'Manager');
    const roleTask = await fx.insertTask({
      projectId,
      title: 'Judge what waits for review',
      agentId: reviewer,
    });
    const plainTask = await fx.insertTask({
      projectId,
      title: 'Judge the importer once',
      status: 'backlog',
      agentId: reviewer,
    });
    const managerTask = await fx.insertTask({
      projectId,
      title: 'Manage the board',
      status: 'in_progress',
      agentId: manager,
    });
    await sql`
      INSERT INTO app.sandbox_sessions (org_id, session_id, status,
        owner_type, owner_id, created_by, created_at_ms, expires_at_ms)
      VALUES (${orgId}, ${`pa-${reviewer}`}, 'stopped', 'project_agent',
        ${reviewer}, 'itest:role-talk', ${workspaceMadeAt},
        ${Date.now() + 24 * 3_600_000})
    `;
    const dispatch: ProjectDispatch = {
      enabled: true,
      agents: [reviewer],
      maxConcurrentRuns: 1,
      statuses: ['todo'],
      assignment: 'assigned',
      standingRoles: [
        {
          key: 'reviewer',
          taskId: roleTask,
          agentId: reviewer,
          cron: '* * * * *',
          timezone: 'Europe/Zurich',
          brief: 'Judge what waits for you, oldest first.',
        },
      ],
    };
    await transactSerializable(sql, (tx) =>
      saveProjectDispatch(tx, owner, {
        projectId,
        dispatch,
        expectedHash: null,
      }),
    );
    /** The role's next occurrence, started by a pass as every one is. */
    const occurs = async (): Promise<void> => {
      await sql`
        DELETE FROM app.project_standing_role_occurrences
        WHERE project_id = ${projectId}
      `;
      await sql`
        UPDATE app.project_dispatch SET updated_at_ms = ${Date.now() - 120_000}
        WHERE project_id = ${projectId}
      `;
      const pass = await runDispatchPass(
        sql,
        { organizationId: orgId, projectId, trigger: 'manual' },
        {
          askHost: () =>
            Promise.resolve({
              admitted: true,
              retryAfterMs: null,
              reason: null,
              evidence: { stand_in: 'admit' },
            }),
        },
      );
      if (pass?.started.some((start) => start.taskId === roleTask) !== true) {
        throw new Error(
          `itest: the occurrence did not start: ${JSON.stringify(pass)}`,
        );
      }
    };
    // The manager's own live run, which puts other agents to work.
    const managerRun = await sql.begin((tx) =>
      kickAgentRun(tx, {
        organizationId: orgId,
        projectId,
        taskId: managerTask,
        agentId: manager,
        harness: 'claude-code',
        model: 'itest-model',
        startedBy: userId,
        trigger: 'manual',
      }),
    );
    const managerStarts = (
      taskId: string,
      resumeFrom?: { runId: string; approvalId: string },
    ) =>
      transactSerializable(sql, (tx) =>
        startDelegatedAgentRun(tx, {
          organizationId: orgId,
          scopeProjectIds: [projectId],
          taskId,
          startedBy: userId,
          via: { kind: 'agent', runId: managerRun.runId, agentId: manager },
          agentId: reviewer,
          feedback: 'itest: from the manager',
          ...(resumeFrom !== undefined ? { resumeFrom } : {}),
        }),
      );

    // 1. The first occurrence: nothing to go on in. It asks a question.
    await occurs();
    const first = await planOf(roleTask);
    await converses(roleTask, 'conv-morning');
    const asked = await reports(roleTask, 'Question: may I merge on Fridays?');
    const reviews = await sql<{ id: string }[]>`
      SELECT id FROM app.approvals
      WHERE resource_type = 'task_review' AND resource_id = ${roleTask}
        AND status = 'pending'
    `;
    const approvalId = reviews[0]?.id ?? '';

    // 2. The manager answers it: the same piece of work goes on.
    const answered = await managerStarts(roleTask, {
      runId: asked,
      approvalId,
    });
    const answerRun = await newest(roleTask);
    const answer = await planOf(roleTask);
    const review = await sql<
      { status: string; withdrawn: boolean | null; answeredBy: string | null }[]
    >`
      SELECT status, (metadata ->> 'withdrawn')::boolean AS withdrawn,
             metadata -> 'questionAnswer' ->> 'runId' AS "answeredBy"
      FROM app.approvals WHERE id = ${approvalId}
    `;
    record(
      'standing role: another agent’s answer to its question goes on in the conversation that asked, and the review says which run carried it [TASK-R112]',
      first.resume === undefined &&
        first.sweep &&
        answered.outcome === 'started' &&
        answer.resume === 'conv-morning' &&
        review[0]?.status === 'rejected' &&
        review[0].withdrawn === true &&
        review[0].answeredBy === answerRun.id,
      `first=${JSON.stringify(first)} answered=${JSON.stringify(answered)} plan=${JSON.stringify(answer)} review=${JSON.stringify(review)}`,
    );
    await converses(roleTask, 'conv-morning');
    await reports(roleTask, 'Merged nothing on a Friday.');

    // 3. The next occurrence: a new conversation, the last process reaped.
    await occurs();
    const occurrence = await planOf(roleTask);
    record(
      'standing role: the next occurrence of its schedule begins a new conversation over the same workspace [TASK-R112]',
      occurrence.resume === undefined &&
        occurrence.sweep &&
        !occurrence.inspectNote &&
        occurrence.predecessorExecId === answerRun.execId,
      `plan=${JSON.stringify(occurrence)}`,
    );

    // 4. It dies before its harness starts. Its retry takes up the new piece
    // of work and not the conversation of the occurrence before.
    await ageRuns(roleTask);
    const skips: string[] = [];
    await failNewestRunAndRetry(sql, roleTask, skips);
    const retryOfNothing = await planOf(roleTask);
    await converses(roleTask, 'conv-noon');
    // 5. That one launches and crashes: its retry goes on where it was.
    await failNewestRunAndRetry(sql, roleTask, skips);
    const retryOfWork = await planOf(roleTask);
    record(
      'standing role: the retry of an occurrence that never launched starts afresh, and the retry of one that did goes on in its conversation with its box kept [TASK-R112]',
      skips.length === 0 &&
        retryOfNothing.resume === undefined &&
        retryOfWork.resume === 'conv-noon' &&
        !retryOfWork.sweep,
      `never launched=${JSON.stringify(retryOfNothing)} crashed=${JSON.stringify(retryOfWork)} skips=${skips.join(',') || 'none'} runs=${describeRuns(await runsOf(sql, roleTask))}`,
    );

    // 6. A person takes the role up by hand: the same conversation.
    await converses(roleTask, 'conv-noon');
    await reports(roleTask, 'Judged four tasks.');
    const byHand: Record<string, string | undefined> = {};
    for (const trigger of ['manual', 'mention'] as const) {
      await kick(roleTask, trigger);
      byHand[trigger] = (await planOf(roleTask)).resume;
      await cancelNewest(roleTask);
    }
    // 7. The manager puts the role to work again, without an answer.
    const woken = await managerStarts(roleTask);
    const wake = await planOf(roleTask);
    record(
      'standing role: a person’s start goes on in the last conversation, and another agent’s start begins a new one [TASK-R112]',
      byHand.manual === 'conv-noon' &&
        byHand.mention === 'conv-noon' &&
        woken.outcome === 'started' &&
        wake.resume === undefined,
      `by hand=${JSON.stringify(byHand)} woken=${JSON.stringify(woken)} plan=${JSON.stringify(wake)}`,
    );

    // 8. The same start on a task that is no role's goes on as before.
    await managerStarts(plainTask);
    await converses(plainTask, 'conv-importer');
    await reports(plainTask, 'The importer is fine.');
    const again = await managerStarts(plainTask);
    const plain = await planOf(plainTask);
    record(
      'standing role: another agent’s start of a task that is no standing role’s goes on in its conversation [TASK-R112]',
      again.outcome === 'started' && plain.resume === 'conv-importer',
      `again=${JSON.stringify(again)} plan=${JSON.stringify(plain)}`,
    );
  } finally {
    await sql`
      UPDATE app.project_dispatch SET enabled = false
      WHERE project_id = ${projectId}
    `;
    await sql`
      UPDATE app.project_agent_runs SET status = 'cancelled',
        settled_at_ms = ${Date.now()}, updated_at_ms = ${Date.now()}
      WHERE project_id = ${projectId} AND status IN ('queued', 'running')
    `;
    await sql`
      DELETE FROM app.sandbox_sessions WHERE session_id = ${`pa-${reviewer}`}
    `;
    await release();
  }
}
