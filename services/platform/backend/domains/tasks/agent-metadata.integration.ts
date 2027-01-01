import { createHash, randomUUID } from 'node:crypto';

import { transactSerializable } from '@tale/shared/db/serializable';
import type { Sql, TransactionSql } from 'postgres';

import { memberSessionIdForProjectAgent } from '../../core/sandbox/session_naming.ts';
import { AGENT_TOOL_CATALOG } from '../../core/sandbox/tool_names.ts';
/** Real HTTP/session grants, PostgreSQL rollback and contention for the
 * optional metadata tool. Queued agent work is held by the existing test
 * fixture: no sandbox or provider runs, including in the real-start races. */
import { markAutomationWriterInTx } from '../automations/writer-protocol.ts';
import type { ProjectAuthContext } from '../projects/service.ts';
import { insertSessionToken } from '../sandbox/sessions.ts';
import { updateAgentTaskMetadata } from './agent-metadata.ts';
import {
  fixtures,
  holdAgentJobs,
  type LaneCtx,
  type Recorder,
  runsOf,
} from './delegated-start.integration.ts';
import { startDelegatedAgentRun } from './delegated-start.ts';
import { saveProjectDispatch } from './dispatch-config.ts';
import { runDispatchPass } from './dispatch-pass.ts';
import { raiseAgentWorkers } from './dispatch.integration.ts';
import {
  listTaskDependencies,
  loadTaskOrThrow,
  updateTaskStatus,
} from './service.ts';

type Body = Record<string, unknown>;
const isRecord = (value: unknown): value is Body =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const output = (body: Body): Body => (isRecord(body.output) ? body.output : {});
const refused = (body: Body, code: string) =>
  body.status === 'invalid_args' && String(body.message).startsWith(`${code}:`);

function latch() {
  let resolve: (() => void) | undefined;
  const ready = new Promise<void>((done) => {
    resolve = done;
  });
  return { ready, release: () => resolve?.() };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('metadata integration barrier timed out')),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/** Observe a real task read after PostgreSQL answers it. All methods and
 * non-query SQL helpers are forwarded unchanged; this is a race barrier,
 * not a replacement database or a claim based on scheduling luck. */
function observeTaskRead(tx: TransactionSql, read: () => void): TransactionSql {
  return new Proxy(tx, {
    apply(target, thisArg, args: unknown[]) {
      const result: unknown = Reflect.apply(target, thisArg, args);
      const strings = args[0];
      if (
        Array.isArray(strings) &&
        'raw' in strings &&
        strings.join('?').includes('FROM app.tasks') &&
        strings.join('?').trim().startsWith('SELECT')
      ) {
        return Promise.resolve(result).then((rows) => {
          read();
          return rows;
        });
      }
      return result;
    },
  });
}

export async function checkAgentTaskMetadata(
  sql: Sql,
  base: string,
  ctx: LaneCtx,
  record: Recorder,
): Promise<void> {
  const { orgId, userId } = ctx;
  const fx = fixtures(sql, ctx);
  const project = randomUUID();
  const otherProject = randomUUID();
  const foreignProject = randomUUID();
  const foreignOrg = randomUUID();
  const manager = randomUUID();
  const worker = randomUUID();
  const otherWorker = randomUUID();
  const outsider = randomUUID();
  const editor = `metadata-editor-${fx.suffix}`;
  const tokens: string[] = [];
  const sessions = new Set<string>();
  const releaseJobs = await holdAgentJobs(sql, fx.suffix, [
    project,
    otherProject,
  ]);

  const task = (title: string, agentId?: string, status = 'todo') =>
    fx.insertTask({
      projectId: project,
      title,
      status,
      ...(agentId !== undefined ? { agentId } : {}),
    });
  const state = (id: string) => loadTaskOrThrow(sql, id, orgId);
  const counts = async (id: string) => {
    const rows = await sql<
      { runs: number; activity: number; audits: number; hints: number }[]
    >`
      SELECT (SELECT count(*)::int FROM app.project_agent_runs WHERE task_id = ${id}) AS runs,
        (SELECT count(*)::int FROM app.task_activity WHERE task_id = ${id}) AS activity,
        (SELECT count(*)::int FROM app.audit_logs WHERE org_id = ${orgId} AND resource_id = ${id}) AS audits,
        (SELECT count(*)::int FROM app_realtime.outbox WHERE org_id = ${orgId} AND entity = 'task' AND entity_id = ${id}) AS hints
    `;
    return rows[0];
  };
  const dispatch = async (
    token: string,
    args: Body,
    tool = 'task_update_metadata',
  ): Promise<Body> => {
    const response = await fetch(`${base}/api/tools/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool, args }),
    });
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error('metadata tool returned no object');
    return body;
  };
  const tokenFor = async (
    sessionId: string,
    execId?: string,
    grants = ['task_get', 'task_update_metadata'],
  ) => {
    const token = `itest-metadata-${randomUUID()}`;
    tokens.push(token);
    await insertSessionToken(sql, {
      organizationId: orgId,
      sessionId,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      scope: {
        agentKind: 'claude-code',
        allowedModels: [],
        connectorGrants: [],
        budgetCents: 100,
        toolGrants: grants,
        ...(execId === undefined ? {} : { taskRun: { execId } }),
      },
      ttlMs: 600_000,
    });
    return token;
  };
  const liveRun = async (
    agentId: string,
    taskId: string,
    sessionId = `pa-${agentId}`,
  ) => {
    const execId = `metadata-${randomUUID()}`;
    const rows = await sql<{ id: string }[]>`
      INSERT INTO app.project_agent_runs (org_id, project_id, task_id, agent_id, exec_id, session_id, status, harness, model, trigger, started_by, started_at_ms, launched_at_ms, deadline_at_ms, updated_at_ms)
      VALUES (${orgId}, ${project}, ${taskId}, ${agentId}, ${execId}, ${sessionId}, 'running', 'claude-code', 'itest-model', 'manual', ${editor}, ${fx.now}, ${fx.now}, ${fx.now + 3_600_000}, ${fx.now}) RETURNING id
    `;
    await sql`INSERT INTO app.sandbox_sessions (org_id, session_id, status, owner_type, owner_id, created_by, created_at_ms, expires_at_ms) VALUES (${orgId}, ${sessionId}, 'active', 'project_agent', ${agentId}, 'itest:metadata', ${fx.now}, ${fx.now + 3_600_000}) ON CONFLICT DO NOTHING`;
    sessions.add(sessionId);
    return {
      id: rows[0]?.id ?? '',
      execId,
      sessionId,
      token: await tokenFor(sessionId, execId),
    };
  };
  const domain = (tx: TransactionSql, patch: unknown) =>
    updateAgentTaskMetadata(tx, {
      organizationId: orgId,
      projectId: project,
      actorId: manager,
      patch,
    });

  try {
    await fx.insertUser(editor, 'editor');
    await fx.insertProject(project, 'Metadata project');
    await fx.insertProject(otherProject, 'Metadata neighbour');
    const foreignFixtures = fixtures(sql, { ...ctx, orgId: foreignOrg });
    await foreignFixtures.insertProject(foreignProject, 'Other tenant');
    for (const [id, projectId, name] of [
      [manager, project, 'Manager'],
      [worker, project, 'Worker'],
      [otherWorker, project, 'Other worker'],
      [outsider, otherProject, 'Neighbour'],
    ] as const)
      await fx.insertAgent(id, projectId, name);
    const roleTask = await task('Manager role', manager, 'in_progress');
    const issuer = await liveRun(manager, roleTask);
    const target = await task('Idle target');
    const initial = await state(target);
    const changed = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p1',
      agentId: worker,
      expected: { priority: null, assignee: null },
    });
    const stored = await state(target);
    const changedCounts = await counts(target);
    const trail = await sql<
      { actorType: string; actorId: string; action: string }[]
    >`SELECT actor_type AS "actorType", actor_id AS "actorId", action FROM app.task_activity WHERE task_id = ${target} ORDER BY created_at_ms, id`;
    const audit = await sql<
      { actorType: string; actorId: string; metadata: Body }[]
    >`SELECT actor_type AS "actorType", actor_id AS "actorId", metadata FROM app.audit_logs WHERE resource_id = ${target} AND org_id = ${orgId}`;
    record(
      'metadata: live issuer prioritizes and assigns a different idle task without execution, with agent audit and realtime hints',
      changed.status === 'ok' &&
        output(changed).changed === true &&
        stored.priority === 'p1' &&
        stored.assigneeId === worker &&
        stored.status === initial.status &&
        stored.agentRunCount === initial.agentRunCount &&
        changedCounts?.runs === 0 &&
        trail.length === 2 &&
        trail.every(
          (row) => row.actorType === 'agent' && row.actorId === manager,
        ) &&
        audit.length === 2 &&
        audit.every(
          (row) =>
            row.actorType === 'api' &&
            row.actorId === manager &&
            row.metadata.viaAgent === true,
        ) &&
        (changedCounts?.hints ?? 0) >= 2,
      `status=${String(changed.status)} activity=${trail.length} audits=${audit.length} hints=${changedCounts?.hints}`,
    );

    // What a manager is told to do: read the task, then name what it read.
    for (const [what, id, expected] of [
      ['nothing set', await task('Unset'), { priority: null, assignee: null }],
      [
        'both set',
        target,
        { priority: 'p1', assignee: { type: 'agent', id: worker } },
      ],
    ] as const) {
      const seen = output(
        await dispatch(issuer.token, { taskId: id }, 'task_get'),
      );
      const read = isRecord(seen.task) ? seen.task : {};
      const built = {
        priority: read.priority,
        assignee:
          read.assigneeId === null
            ? null
            : { type: read.assigneeType, id: read.assigneeId },
      };
      const same = await dispatch(issuer.token, {
        taskId: id,
        priority: built.priority,
        agentId: read.assigneeId,
        expected: built,
      });
      record(
        `metadata: an expectation built from task_get's priority and assignee is accepted, ${what} [TASK-R111]`,
        JSON.stringify(built) === JSON.stringify(expected) &&
          same.status === 'ok' &&
          output(same).changed === false,
        `read=${JSON.stringify(built)} answer=${JSON.stringify(same)}`,
      );
    }

    const matching = {
      taskId: target,
      priority: 'p1',
      agentId: worker,
      expected: { priority: 'p1', assignee: { type: 'agent', id: worker } },
    };
    const noop = await dispatch(issuer.token, matching);
    record(
      'metadata: matching no-op returns stored values with no duplicate field trail',
      noop.status === 'ok' &&
        output(noop).changed === false &&
        JSON.stringify(await counts(target)) === JSON.stringify(changedCounts),
      `status=${String(noop.status)} changed=${String(output(noop).changed)}`,
    );
    const stale = await dispatch(issuer.token, {
      ...matching,
      expected: { priority: null, assignee: { type: 'agent', id: worker } },
    });
    record(
      'metadata: desired equality does not excuse stale expected metadata',
      refused(stale, 'TASK_METADATA_STALE') &&
        JSON.stringify(await counts(target)) === JSON.stringify(changedCounts),
      String(stale.message),
    );
    const cleared = await dispatch(issuer.token, {
      taskId: target,
      priority: null,
      agentId: null,
      expected: { priority: 'p1', assignee: { type: 'agent', id: worker } },
    });
    record(
      'metadata: explicit null clears priority and ownership without a run',
      cleared.status === 'ok' &&
        (await state(target)).priority === null &&
        (await state(target)).assigneeId === null &&
        (await counts(target))?.runs === 0,
      `status=${String(cleared.status)}`,
    );

    for (const invalid of [
      { taskId: target, priority: 'p0', expected: {} },
      { taskId: target, agentId: null, expected: {} },
      {
        taskId: target,
        priority: 'p0',
        expected: { priority: null },
        status: 'done',
      },
      {
        taskId: target,
        priority: 'p0',
        expected: { priority: null },
        reviewerUserId: userId,
      },
    ]) {
      const before = await state(target);
      const result = await dispatch(issuer.token, invalid);
      record(
        'metadata: omitted expectations or protected fields refuse the complete request',
        result.status === 'invalid_args' &&
          JSON.stringify(await state(target)) === JSON.stringify(before),
        JSON.stringify(Object.keys(invalid)),
      );
    }
    const oldGrants = AGENT_TOOL_CATALOG.map((entry) => entry.name).filter(
      (name) => name !== 'task_update_metadata',
    );
    const ungranted = await dispatch(
      await tokenFor(issuer.sessionId, issuer.execId, oldGrants),
      { taskId: target, priority: 'p0', expected: { priority: null } },
    );
    record(
      'metadata: every old grant together still grants no metadata write',
      ungranted.status === 'unavailable' &&
        JSON.stringify(ungranted).includes('not_granted') &&
        (await state(target)).priority === null,
      `status=${String(ungranted.status)}`,
    );
    const legacy = await dispatch(await tokenFor(issuer.sessionId), {
      taskId: target,
      priority: 'p0',
      expected: { priority: null },
    });
    record(
      'metadata: a legacy token without its own live exec cannot use the new tool',
      legacy.status === 'unavailable' &&
        (await state(target)).priority === null,
      `status=${String(legacy.status)}`,
    );

    const foreign = await fx.insertTask({
      projectId: otherProject,
      title: 'Neighbour task',
    });
    const foreignTenantTask = await foreignFixtures.insertTask({
      projectId: foreignProject,
      title: 'Other tenant task',
    });
    const missing = await dispatch(issuer.token, {
      taskId: randomUUID(),
      priority: 'p0',
      expected: { priority: null },
    });
    const foreignResult = await dispatch(issuer.token, {
      taskId: foreign,
      priority: 'p0',
      expected: { priority: null },
    });
    const foreignTenantResult = await dispatch(issuer.token, {
      taskId: foreignTenantTask,
      priority: 'p0',
      expected: { priority: null },
    });
    record(
      'metadata: foreign-project and foreign-organization tasks are indistinguishable from missing and unchanged',
      missing.status === 'not_found' &&
        JSON.stringify(missing) === JSON.stringify(foreignResult) &&
        JSON.stringify(missing) === JSON.stringify(foreignTenantResult) &&
        (await state(foreign)).priority === null &&
        (await loadTaskOrThrow(sql, foreignTenantTask, foreignOrg)).priority ===
          null,
      `missing=${String(missing.status)} project=${String(foreignResult.status)} tenant=${String(foreignTenantResult.status)}`,
    );
    const wrongAgent = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p0',
      agentId: outsider,
      expected: { priority: null, assignee: null },
    });
    record(
      'metadata: a wrong-project agent refuses a combined priority edit too',
      refused(wrongAgent, 'AGENT_NOT_ALLOWED_IN_PROJECT') &&
        (await state(target)).priority === null &&
        (await state(target)).assigneeId === null,
      String(wrongAgent.message),
    );
    await sql`UPDATE app.tasks SET archived_at_ms = ${Date.now()} WHERE id = ${target}`;
    const archivedTask = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p0',
      expected: { priority: null },
    });
    await sql`UPDATE app.tasks SET archived_at_ms = NULL WHERE id = ${target}`;
    await sql`UPDATE app.projects SET archived_at_ms = ${Date.now()} WHERE id = ${project}`;
    const archivedProject = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p0',
      expected: { priority: null },
    });
    await sql`UPDATE app.projects SET archived_at_ms = NULL WHERE id = ${project}`;
    record(
      'metadata: archived task and project refuse writes',
      refused(archivedTask, 'TASK_ARCHIVED') &&
        refused(archivedProject, 'PROJECT_ARCHIVED') &&
        (await state(target)).priority === null,
      `task=${String(archivedTask.message)} project=${String(archivedProject.message)}`,
    );

    const reviewing = await task('Human review', worker, 'in_review');
    await sql`UPDATE app.tasks SET reviewer_user_id = ${userId} WHERE id = ${reviewing}`;
    const approvals = await sql<
      { id: string }[]
    >`INSERT INTO app.approvals (org_id, resource_type, resource_id, status, metadata, created_at_ms) VALUES (${orgId}, 'task_review', ${reviewing}, 'pending', ${sql.json({ taskId: reviewing, projectId: project, requestedFor: userId, round: 1 })}, ${fx.now}) RETURNING id`;
    const approvalId = approvals[0]?.id ?? '';
    const beforeReview =
      await sql`SELECT * FROM app.approvals WHERE id = ${approvalId}`;
    const ownerRefused = await dispatch(issuer.token, {
      taskId: reviewing,
      priority: 'p0',
      agentId: otherWorker,
      expected: { priority: null, assignee: { type: 'agent', id: worker } },
    });
    const priorityOnly = await dispatch(issuer.token, {
      taskId: reviewing,
      priority: 'p0',
      expected: { priority: null },
    });
    const reviewedState = await state(reviewing);
    record(
      'metadata: owner change leaves a human handoff intact; priority alone preserves approval, reviewer, status and owner',
      refused(ownerRefused, 'TASK_METADATA_OWNER_PROTECTED') &&
        priorityOnly.status === 'ok' &&
        reviewedState.assigneeId === worker &&
        reviewedState.reviewerUserId === userId &&
        reviewedState.status === 'in_review' &&
        reviewedState.priority === 'p0' &&
        JSON.stringify(
          await sql`SELECT * FROM app.approvals WHERE id = ${approvalId}`,
        ) === JSON.stringify(beforeReview),
      `ownership=${String(ownerRefused.status)} priority=${String(priorityOnly.status)}`,
    );
    await sql`UPDATE app.tasks SET status = 'todo' WHERE id = ${reviewing}`;
    const pendingDespiteStatus = await dispatch(issuer.token, {
      taskId: reviewing,
      agentId: null,
      expected: { assignee: { type: 'agent', id: worker } },
    });
    record(
      'metadata: a still-pending review protects ownership even under an open column',
      refused(pendingDespiteStatus, 'TASK_METADATA_OWNER_PROTECTED') &&
        (await state(reviewing)).assigneeId === worker,
      String(pendingDespiteStatus.message),
    );

    const askedTask = await task('Human question', worker, 'in_progress');
    const runs = await sql.begin(async (fixtureTx) => {
      await markAutomationWriterInTx(fixtureTx);
      return fixtureTx<
        { id: string }[]
      >`INSERT INTO app.automation_runs (org_id, project_id, name, version, status, mode, started_by, input, detail, started_at_ms) VALUES (${orgId}, ${project}, ${`itest/metadata-${fx.suffix}`}, 1, 'waiting', 'live', ${editor}, ${sql.json({ task: { id: askedTask } })}, 'agent:triage', ${fx.now}) RETURNING id`;
    });
    const automationId = runs[0]?.id ?? '';
    const asks = await sql<
      { id: string }[]
    >`INSERT INTO app.automation_human_asks (org_id, run_id, node_id, session_id, exec_id, question, status, expires_at_ms, task_id, created_at_ms) VALUES (${orgId}, ${automationId}, 'triage', ${`wf-${fx.suffix}`}, 'exec-ask', 'Which path?', 'pending', ${fx.now + 3_600_000}, ${askedTask}, ${fx.now}) RETURNING id`;
    const askId = asks[0]?.id ?? '';
    const beforeAsk =
      await sql`SELECT * FROM app.automation_human_asks WHERE id = ${askId}`;
    const questionRefused = await dispatch(issuer.token, {
      taskId: askedTask,
      agentId: null,
      expected: { assignee: { type: 'agent', id: worker } },
    });
    const questionPriority = await dispatch(issuer.token, {
      taskId: askedTask,
      priority: 'p2',
      expected: { priority: null },
    });
    record(
      'metadata: an automation awaiting a person holds ownership and its question survives priority triage',
      refused(questionRefused, 'TASK_HAS_LIVE_RUN') &&
        questionPriority.status === 'ok' &&
        JSON.stringify(
          await sql`SELECT * FROM app.automation_human_asks WHERE id = ${askId}`,
        ) === JSON.stringify(beforeAsk) &&
        (await state(askedTask)).assigneeId === worker,
      `owner=${String(questionRefused.status)} priority=${String(questionPriority.status)}`,
    );

    // A running issuer may be assigned an idle task, but a live target held
    // by another worker must not be transferred to that issuer.
    const liveTarget = await task('Live worker', worker, 'in_progress');
    await liveRun(worker, liveTarget);
    const toSelf = await dispatch(issuer.token, {
      taskId: liveTarget,
      agentId: manager,
      expected: { assignee: { type: 'agent', id: worker } },
    });
    const idleSelf = await dispatch(issuer.token, {
      taskId: target,
      agentId: manager,
      expected: { assignee: null },
    });
    record(
      'metadata: target occupancy blocks transfer to the running issuer; assigning that issuer an idle target starts nothing',
      refused(toSelf, 'TASK_HAS_LIVE_RUN') &&
        idleSelf.status === 'ok' &&
        (await counts(target))?.runs === 0 &&
        (await state(liveTarget)).assigneeId === worker,
      `live=${String(toSelf.status)} idle=${String(idleSelf.status)}`,
    );

    // Provoke a failure AFTER the assignment writer: the existing edit
    // writer rejects inconsistent legacy dates. The whole transaction,
    // including assignment activity/audit/outbox, must roll back.
    const rollback = await task('Rollback');
    await sql`UPDATE app.tasks SET start_date_ms = 2000, due_date_ms = 1000 WHERE id = ${rollback}`;
    const beforeRollback = await state(rollback);
    const rollbackCounts = await counts(rollback);
    const rollbackResult = await dispatch(issuer.token, {
      taskId: rollback,
      priority: 'p1',
      agentId: otherWorker,
      expected: { priority: null, assignee: null },
    });
    record(
      'metadata: failure after assignment rolls back both fields and the whole change trail',
      refused(rollbackResult, 'TASK_SCHEDULE_INVALID') &&
        JSON.stringify(await state(rollback)) ===
          JSON.stringify(beforeRollback) &&
        JSON.stringify(await counts(rollback)) ===
          JSON.stringify(rollbackCounts),
      String(rollbackResult.message),
    );

    const firstReady = latch();
    const releaseFirst = latch();
    const secondRead = latch();
    const concurrent = await task('Concurrent triage');
    const first = transactSerializable(sql, async (tx) => {
      const result = await domain(tx, {
        taskId: concurrent,
        priority: 'p1',
        expected: { priority: null },
      });
      firstReady.release();
      await bounded(releaseFirst.ready);
      return result;
    });
    let second: Promise<unknown> | undefined;
    try {
      await bounded(firstReady.ready);
      second = transactSerializable(sql, (tx) =>
        domain(observeTaskRead(tx, secondRead.release), {
          taskId: concurrent,
          priority: 'p2',
          expected: { priority: null },
        }),
      ).then(
        () => 'unexpected-write',
        (error: unknown) => (isRecord(error) ? error.code : String(error)),
      );
      await bounded(secondRead.ready);
    } finally {
      releaseFirst.release();
    }
    const concurrentResult = await bounded(Promise.all([first, second]));
    record(
      'metadata: concurrent expected-value writers share the real task lock and the loser retries into a stale refusal',
      concurrentResult[1] === 'TASK_METADATA_STALE' &&
        (await state(concurrent)).priority === 'p1' &&
        (await counts(concurrent))?.activity === 1,
      `second=${String(concurrentResult[1])}`,
    );

    // Ordered, overlapping snapshots in both directions: no timing gamble.
    for (const metadataFirst of [true, false]) {
      const a = randomUUID();
      const b = randomUUID();
      await fx.insertAgent(a, project, 'Race first worker');
      await fx.insertAgent(b, project, 'Race next worker');
      const targetId = await task(`Start race ${metadataFirst}`, a);
      const wrote = latch();
      const release = latch();
      const read = latch();
      const triage = (tx: TransactionSql) =>
        domain(tx, {
          taskId: targetId,
          agentId: b,
          expected: { assignee: { type: 'agent', id: a } },
        });
      const start = (tx: TransactionSql) =>
        startDelegatedAgentRun(tx, {
          organizationId: orgId,
          scopeProjectIds: [project],
          taskId: targetId,
          startedBy: editor,
          via: { kind: 'agent', runId: issuer.id, agentId: manager },
          moveToInProgress: false,
        });
      const winner = transactSerializable(sql, async (tx) => {
        const result = metadataFirst ? await triage(tx) : await start(tx);
        wrote.release();
        await bounded(release.ready);
        return result;
      });
      let follower: Promise<unknown> | undefined;
      try {
        await bounded(wrote.ready);
        follower = transactSerializable(sql, async (tx) =>
          metadataFirst
            ? await start(observeTaskRead(tx, read.release))
            : await triage(observeTaskRead(tx, read.release)),
        ).then(
          (value) => value,
          (error: unknown) => (isRecord(error) ? error.code : String(error)),
        );
        await bounded(read.ready);
      } finally {
        release.release();
      }
      const results = await bounded(Promise.all([winner, follower]));
      const finalRuns = await runsOf(sql, targetId);
      const finalTask = await state(targetId);
      const expectedAgent = metadataFirst ? b : a;
      record(
        `metadata: real start/assignment race (${metadataFirst ? 'metadata first' : 'start first'}) keeps the started agent and durable owner identical`,
        finalRuns.length === 1 &&
          finalRuns[0]?.agentId === expectedAgent &&
          finalTask.assigneeId === expectedAgent &&
          (metadataFirst || results[1] === 'TASK_HAS_LIVE_RUN'),
        `runs=${finalRuns.length} ownerMatches=${finalTask.assigneeId === finalRuns[0]?.agentId} follower=${typeof results[1] === 'string' ? results[1] : 'accepted'}`,
      );
    }

    await fx.setRole(editor, 'member');
    const demoted = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p0',
      expected: { priority: null },
    });
    await fx.setRole(editor, 'editor');
    record(
      'metadata: the issuer starter losing project edit authority revokes triage',
      demoted.status === 'unavailable' &&
        (await state(target)).priority === null,
      `status=${String(demoted.status)}`,
    );
    const memberAgent = randomUUID();
    await fx.insertAgent(memberAgent, project, 'Confined');
    const memberTask = await task('Member workspace', memberAgent);
    const memberRun = await liveRun(
      memberAgent,
      memberTask,
      memberSessionIdForProjectAgent(memberAgent, editor),
    );
    const confined = await dispatch(memberRun.token, {
      taskId: memberTask,
      priority: 'p0',
      expected: { priority: null },
    });
    record(
      'metadata: a member workspace stays confined even after its starter is an editor',
      confined.status === 'unavailable' &&
        (await state(memberTask)).priority === null,
      `status=${String(confined.status)}`,
    );
    await sql`UPDATE app.project_agent_runs SET status = 'settled', settled_at_ms = ${Date.now()} WHERE id = ${issuer.id}`;
    const ended = await dispatch(issuer.token, {
      taskId: target,
      priority: 'p0',
      expected: { priority: null },
    });
    record(
      'metadata: a finished issuer cannot continue triage with its old token',
      ended.status === 'unavailable' &&
        JSON.stringify(ended).includes('run_ended') &&
        (await state(target)).priority === null,
      `status=${String(ended.status)}`,
    );
  } finally {
    await releaseJobs();
    await sql`DELETE FROM app.sandbox_session_tokens WHERE token_hash = ANY(${tokens.map((token) => createHash('sha256').update(token).digest('hex'))})`;
    await sql`DELETE FROM app.sandbox_sessions WHERE session_id = ANY(${[...sessions]})`;
    await sql.begin(async (fixtureTx) => {
      await markAutomationWriterInTx(fixtureTx);
      return fixtureTx`DELETE FROM app.automation_runs WHERE org_id = ${orgId} AND name = ${`itest/metadata-${fx.suffix}`}`;
    });
    await sql`DELETE FROM app.approvals WHERE org_id = ${orgId} AND metadata ->> 'projectId' = ${project}`;
    await sql`DELETE FROM app.projects WHERE id = ANY(${[project, otherProject, foreignProject]})`;
    await fx.teardownUsers();
  }
}

/**
 * `blockedBy` of the same tool [TASK-R110]: an agent links a task to the
 * tasks it waits for over the real tool door, and the project's dispatch
 * leaves the linked To do task alone until the last of them is done or
 * cancelled. The links, their refusals, the whole request's rollback and two
 * links that would close a circle at once run on real PostgreSQL; agent turns
 * and dispatch passes are held, so every pass is the lane's own.
 */
export async function checkAgentTaskBlockers(
  sql: Sql,
  base: string,
  ctx: LaneCtx,
  record: Recorder,
): Promise<void> {
  const { orgId, userId } = ctx;
  const fx = fixtures(sql, ctx);
  const project = randomUUID();
  const neighbour = randomUUID();
  const foreignOrg = randomUUID();
  const foreignProject = randomUUID();
  const manager = randomUUID();
  const outsider = randomUUID();
  const runners = [randomUUID(), randomUUID(), randomUUID()] as const;
  const editor = `blockers-editor-${fx.suffix}`;
  const sessionId = `pa-${manager}`;
  const hashes: string[] = [];
  const owner: ProjectAuthContext = {
    organizationId: orgId,
    userId,
    role: 'owner',
    teamIds: [],
  };
  const releaseJobs = await holdAgentJobs(
    sql,
    `blockers_${fx.suffix}`,
    [project, neighbour],
    { extraQueues: ['tasks.dispatch_project', 'task.agent_park_wake'] },
  );
  const restoreQuota = await raiseAgentWorkers(sql, orgId, 10);

  const task = (title: string, status = 'todo', agentId?: string) =>
    fx.insertTask({
      projectId: project,
      title,
      status,
      ...(agentId !== undefined ? { agentId } : {}),
    });
  const links = async (blocked: string) =>
    (
      await sql<{ id: string }[]>`
        SELECT blocker_task_id AS id FROM app.task_dependencies
        WHERE blocked_task_id = ${blocked} ORDER BY blocker_task_id
      `
    ).map((row) => row.id);
  /** Everything one request could leave on a task. */
  const trace = async (id: string) =>
    JSON.stringify([
      await loadTaskOrThrow(sql, id, orgId),
      await links(id),
      await sql`
        SELECT (SELECT count(*)::int FROM app.task_activity WHERE task_id = ${id}) AS activity,
          (SELECT count(*)::int FROM app.audit_logs WHERE org_id = ${orgId} AND resource_id = ${id}) AS audits,
          (SELECT count(*)::int FROM app_realtime.outbox WHERE org_id = ${orgId} AND entity = 'task' AND entity_id = ${id}) AS hints
      `,
    ]);
  const run = async (agentId: string, taskId: string) => {
    const execId = `blockers-${randomUUID()}`;
    await sql`
      INSERT INTO app.project_agent_runs (org_id, project_id, task_id, agent_id, exec_id, session_id, status, harness, model, trigger, started_by, started_at_ms, launched_at_ms, deadline_at_ms, updated_at_ms)
      VALUES (${orgId}, ${project}, ${taskId}, ${agentId}, ${execId}, ${`pa-${agentId}`}, 'running', 'claude-code', 'itest-model', 'manual', ${editor}, ${fx.now}, ${fx.now}, ${fx.now + 3_600_000}, ${fx.now})
    `;
    return execId;
  };
  const tokenFor = async (execId: string, toolGrants: string[]) => {
    const token = `itest-blockers-${randomUUID()}`;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    hashes.push(tokenHash);
    await insertSessionToken(sql, {
      organizationId: orgId,
      sessionId,
      tokenHash,
      scope: {
        agentKind: 'claude-code',
        allowedModels: [],
        connectorGrants: [],
        budgetCents: 100,
        toolGrants,
        taskRun: { execId },
      },
      ttlMs: 600_000,
    });
    return token;
  };
  const callAs = async (
    token: string,
    tool: string,
    args: Body,
  ): Promise<Body> => {
    const response = await fetch(`${base}/api/tools/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool, args }),
    });
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error('blockers tool returned no object');
    return body;
  };

  try {
    await fx.insertUser(editor, 'editor');
    await fx.insertProject(project, 'Blockers project');
    await fx.insertProject(neighbour, 'Blockers neighbour');
    const foreign = fixtures(sql, { ...ctx, orgId: foreignOrg });
    await foreign.insertProject(foreignProject, 'Other tenant');
    await fx.insertAgent(manager, project, 'Manager');
    await fx.insertAgent(outsider, neighbour, 'Neighbour');
    for (const [index, id] of runners.entries())
      await fx.insertAgent(id, project, `Runner ${index}`);
    await sql`
      INSERT INTO app.sandbox_sessions (org_id, session_id, status, owner_type, owner_id, created_by, created_at_ms, expires_at_ms)
      VALUES (${orgId}, ${sessionId}, 'active', 'project_agent', ${manager}, 'itest:blockers', ${fx.now}, ${fx.now + 3_600_000})
    `;
    const execId = await run(
      manager,
      await task('Manager role', 'in_progress', manager),
    );
    const token = await tokenFor(execId, [
      'task_find',
      'task_get',
      'task_update_metadata',
    ]);
    const change = (taskId: string, blockedBy: Body, more: Body = {}) =>
      callAs(token, 'task_update_metadata', { taskId, blockedBy, ...more });
    const read = async (taskId: string, end = 'blockedBy') =>
      JSON.stringify(output(await callAs(token, 'task_get', { taskId }))[end]);
    const rowOf = async (taskId: string, args: Body = {}): Promise<Body> => {
      const found = output(
        await callAs(token, 'task_find', { limit: 50, ...args }),
      ).tasks;
      return (
        (Array.isArray(found) ? found : []).find(
          (row): row is Body => isRecord(row) && row.taskId === taskId,
        ) ?? {}
      );
    };

    // ---- the link, its trail and both readers -----------------------------
    const waiting = await task('Ship the importer', 'backlog');
    const first = await task('Agree the format', 'in_progress');
    const added = await change(waiting, { add: [first] });
    const edges = await sql<Body[]>`
      SELECT org_id AS "orgId", project_id AS "projectId",
        blocker_task_id AS blocker, created_by AS "createdBy",
        created_by_type AS "createdByType"
      FROM app.task_dependencies WHERE blocked_task_id = ${waiting}
    `;
    const lines = await sql<Body[]>`
      SELECT actor_type AS "actorType", actor_id AS "actorId", action,
        to_value AS "toValue"
      FROM app.task_activity WHERE task_id = ${waiting}
    `;
    const audits = await sql<Body[]>`
      SELECT actor_type AS "actorType", actor_id AS "actorId", action, metadata
      FROM app.audit_logs WHERE org_id = ${orgId} AND resource_id = ${waiting}
    `;
    const answered = JSON.stringify(output(added).blockedBy);
    const board = await listTaskDependencies(sql, owner, waiting);
    record(
      'blockers: an agent links a task to the one it waits for, without an expectation; the link, its timeline line and its audit entry name the agent [TASK-R110]',
      added.status === 'ok' &&
        output(added).changed === true &&
        JSON.stringify(edges) ===
          JSON.stringify([
            {
              orgId,
              projectId: project,
              blocker: first,
              createdBy: manager,
              createdByType: 'agent',
            },
          ]) &&
        JSON.stringify(lines) ===
          JSON.stringify([
            {
              actorType: 'agent',
              actorId: manager,
              action: 'dependency.added',
              toValue: first,
            },
          ]) &&
        audits.length === 1 &&
        audits[0]?.action === 'task.dependency.added' &&
        audits[0].actorType === 'api' &&
        audits[0].actorId === manager &&
        isRecord(audits[0].metadata) &&
        audits[0].metadata.viaAgent === true &&
        audits[0].metadata.blockerTaskId === first,
      `${JSON.stringify(added)} edges=${JSON.stringify(edges)} lines=${JSON.stringify(lines)} audits=${JSON.stringify(audits)}`,
    );
    record(
      'blockers: the answer, task_get and the board name the same blocker, and its task_find row counts it [TASK-R110]',
      answered ===
        JSON.stringify([
          { taskId: first, title: 'Agree the format', status: 'in_progress' },
        ]) &&
        (await read(waiting)) === answered &&
        board.blockedBy.length === 1 &&
        board.blockedBy[0]?.id === first &&
        (await rowOf(waiting)).openBlockers === 1 &&
        (await rowOf(first)).openBlockers === 0,
      `answer=${answered} get=${await read(waiting)} board=${board.blockedBy.length} row=${JSON.stringify((await rowOf(waiting)).openBlockers)}`,
    );

    // Cancelling a blocker frees what waits for it, so it names them: the
    // unfinished ones on the board, never another project's.
    const followers = {
      finished: await task('Shipped already', 'done'),
      shelved: await task('Shelved follower'),
      elsewhere: await fx.insertTask({
        projectId: neighbour,
        title: 'Neighbour follower',
      }),
    };
    for (const id of Object.values(followers))
      await fx.block(id, first, project);
    await sql`UPDATE app.tasks SET archived_at_ms = ${fx.now} WHERE id = ${followers.shelved}`;
    const blocks = await read(first, 'blocks');
    record(
      'blockers: task_get names the unfinished tasks that wait for a task, and no finished, archived or foreign one [TASK-R110]',
      blocks ===
        JSON.stringify([
          { taskId: waiting, title: 'Ship the importer', status: 'backlog' },
        ]) && (await read(waiting, 'blocks')) === '[]',
      `blocks=${blocks}`,
    );

    const before = await trace(waiting);
    const again = await change(waiting, { add: [first] });
    const absent = await change(waiting, { remove: [randomUUID()] });
    record(
      'blockers: adding a link that is there, or removing one that is not, changes nothing and is no error [TASK-R110]',
      again.status === 'ok' &&
        output(again).changed === false &&
        absent.status === 'ok' &&
        output(absent).changed === false &&
        (await trace(waiting)) === before,
      `again=${JSON.stringify(again)} absent=${JSON.stringify(absent)}`,
    );

    // ---- one request, one transaction -------------------------------------
    const second = await task('Write the importer', 'todo');
    const together = await change(
      waiting,
      { add: [second], remove: [first] },
      {
        priority: 'p1',
        agentId: runners[0],
        expected: { priority: null, assignee: null },
      },
    );
    const both = await loadTaskOrThrow(sql, waiting, orgId);
    record(
      'blockers: links change beside priority and agent in one request [TASK-R110]',
      together.status === 'ok' &&
        both.priority === 'p1' &&
        both.assigneeId === runners[0] &&
        (await links(waiting)).join() === second,
      JSON.stringify(together),
    );

    const worked = await task('Being worked on', 'in_progress', runners[1]);
    await run(runners[1], worked);
    const dated = await task('Dates the wrong way round');
    await sql`UPDATE app.tasks SET start_date_ms = 2000, due_date_ms = 1000 WHERE id = ${dated}`;
    for (const [what, id, code, blockedBy, more] of [
      // The first three refuse only after the link was written: the rollback
      // is the transaction's.
      [
        'an agent of another project',
        second,
        'AGENT_NOT_ALLOWED_IN_PROJECT',
        { add: [first] },
        { agentId: outsider, expected: { assignee: null } },
      ],
      [
        'a transfer under a live run',
        worked,
        'TASK_HAS_LIVE_RUN',
        { add: [first] },
        {
          agentId: runners[0],
          expected: { assignee: { type: 'agent', id: runners[1] } },
        },
      ],
      [
        'a priority the edit refuses',
        dated,
        'TASK_SCHEDULE_INVALID',
        { add: [first] },
        { priority: 'p0', expected: { priority: null } },
      ],
      [
        'a stale priority',
        second,
        'TASK_METADATA_STALE',
        { add: [first] },
        { priority: 'p0', expected: { priority: 'p3' } },
      ],
      [
        'one bad blocker among good ones',
        second,
        'TASK_DEPENDENCY_SELF',
        { add: [first, second] },
        {},
      ],
    ] as const) {
      const untouched = await trace(id);
      const result = await change(id, blockedBy, more);
      record(
        `blockers: ${what} refuses the whole request, its links included [TASK-R110]`,
        refused(result, code) && (await trace(id)) === untouched,
        JSON.stringify(result),
      );
    }
    const underRun = await change(worked, { add: [first] });
    record(
      'blockers: a live run on the blocked task is no obstacle to the link, and goes on [TASK-R110]',
      underRun.status === 'ok' &&
        (await links(worked)).join() === first &&
        (await runsOf(sql, worked)).every((row) => row.status === 'running'),
      JSON.stringify(underRun),
    );

    // ---- what is refused ---------------------------------------------------
    const third = await task('Publish the importer');
    await change(third, { add: [waiting] });
    const archived = await task('Shelved', 'todo');
    await sql`UPDATE app.tasks SET archived_at_ms = ${fx.now} WHERE id = ${archived}`;
    const context = await task('Standing review');
    await sql`UPDATE app.tasks SET review_context = true WHERE id = ${context}`;
    const elsewhere = await fx.insertTask({
      projectId: neighbour,
      title: 'Neighbour task',
    });
    const otherTenant = await foreign.insertTask({
      projectId: foreignProject,
      title: 'Other tenant task',
    });
    const nowhere = randomUUID();
    const answers = new Map<string, Body>();
    for (const [what, blocked, blocker, code] of [
      ['itself', waiting, waiting, 'TASK_DEPENDENCY_SELF'],
      ['a task that waits for it', second, waiting, 'TASK_DEPENDENCY_CYCLE'],
      [
        'a task that waits for it through another',
        second,
        third,
        'TASK_DEPENDENCY_CYCLE',
      ],
      ['an archived task', second, archived, 'TASK_ARCHIVED'],
      [
        'a managed review context',
        second,
        context,
        'TASK_DEPENDENCY_REVIEW_CONTEXT',
      ],
      [
        'a task of another project',
        second,
        elsewhere,
        'TASK_DEPENDENCY_PROJECT_MISMATCH',
      ],
      [
        'a task of another organization',
        second,
        otherTenant,
        'TASK_DEPENDENCY_PROJECT_MISMATCH',
      ],
      ['no task at all', second, nowhere, 'TASK_DEPENDENCY_PROJECT_MISMATCH'],
    ] as const) {
      const untouched = await trace(blocked);
      const result = await change(blocked, { add: [blocker] });
      answers.set(blocker, result);
      record(
        `blockers: a link to ${what} is refused with what to do, and nothing is written [TASK-R110]`,
        refused(result, code) &&
          String(result.message).length > code.length + 40 &&
          (await trace(blocked)) === untouched,
        JSON.stringify(result),
      );
    }
    const elsewhereAnswers = [elsewhere, otherTenant, nowhere].map((id) =>
      JSON.stringify(answers.get(id)),
    );
    record(
      'blockers: a blocker elsewhere reads like one that does not exist, and the answer says that a link stays within one project [TASK-R110]',
      new Set(elsewhereAnswers).size === 1 &&
        elsewhereAnswers[0].includes('A link stays within one project') &&
        elsewhereAnswers[0].includes('write a comment'),
      JSON.stringify(elsewhereAnswers),
    );
    const unreached = await change(elsewhere, { add: [elsewhere] });
    const missing = await change(nowhere, { add: [first] });
    record(
      'blockers: a task of a board the agent does not reach is refused like one that does not exist [TASK-R110]',
      unreached.status === 'not_found' &&
        JSON.stringify(unreached) === JSON.stringify(missing) &&
        (await links(elsewhere)).length === 0,
      `unreached=${JSON.stringify(unreached)} missing=${JSON.stringify(missing)}`,
    );
    const ungranted = await callAs(
      await tokenFor(
        execId,
        AGENT_TOOL_CATALOG.map((entry) => entry.name).filter(
          (name) => name !== 'task_update_metadata',
        ),
      ),
      'task_update_metadata',
      { taskId: second, blockedBy: { add: [first] } },
    );
    record(
      'blockers: every other grant together still sets no link [TASK-R110]',
      ungranted.status === 'unavailable' &&
        JSON.stringify(ungranted).includes('not_granted') &&
        (await links(second)).length === 0,
      JSON.stringify(ungranted),
    );

    for (const status of ['in_review', 'done', 'cancelled']) {
      const closed = await task(`Already ${status}`, status);
      await fx.block(closed, first, project);
      const untouched = await trace(closed);
      const results = [
        await change(closed, { add: [third] }),
        await change(closed, { remove: [first] }),
      ];
      record(
        `blockers: a task in ${status} neither takes a blocker nor loses one [TASK-R110]`,
        results.every((result) =>
          refused(result, 'TASK_METADATA_BLOCKERS_PROTECTED'),
        ) && (await trace(closed)) === untouched,
        JSON.stringify(results),
      );
    }

    // ---- an archived blocker holds the task until somebody takes it off ----
    const stuck = await task('Held by a shelved task');
    await change(stuck, { add: [first] });
    await sql`UPDATE app.tasks SET archived_at_ms = ${fx.now} WHERE id = ${first}`;
    const shown = await read(stuck);
    const counted = (await rowOf(stuck)).openBlockers;
    await sql`UPDATE app.tasks SET archived_at_ms = ${fx.now} WHERE id = ${stuck}`;
    const frozen = await change(stuck, { remove: [first] });
    await sql`UPDATE app.tasks SET archived_at_ms = NULL WHERE id = ${stuck}`;
    const freed = await change(stuck, { remove: [first] });
    await sql`UPDATE app.tasks SET archived_at_ms = NULL WHERE id = ${first}`;
    record(
      'blockers: an archived blocker is still named and counted while it holds the task, and can be taken off; the links of an archived task stay as they are [TASK-R110]',
      shown ===
        JSON.stringify([
          {
            taskId: first,
            title: 'Agree the format',
            status: 'in_progress',
            archived: true,
          },
        ]) &&
        counted === 1 &&
        refused(frozen, 'TASK_ARCHIVED') &&
        freed.status === 'ok' &&
        JSON.stringify(output(freed).blockedBy) === '[]' &&
        (await rowOf(stuck)).openBlockers === 0,
      `shown=${shown} counted=${String(counted)} frozen=${JSON.stringify(frozen)} freed=${JSON.stringify(freed)}`,
    );

    // ---- two links at once that would close a circle -----------------------
    const left = await task('Left');
    const right = await task('Right');
    const wrote = latch();
    const release = latch();
    const readBoard = latch();
    const link = (tx: TransactionSql, blocked: string, blocker: string) =>
      updateAgentTaskMetadata(tx, {
        organizationId: orgId,
        projectId: project,
        actorId: manager,
        patch: { taskId: blocked, blockedBy: { add: [blocker] } },
      });
    const winner = transactSerializable(sql, async (tx) => {
      await link(tx, left, right);
      wrote.release();
      await bounded(release.ready);
    });
    let follower: Promise<unknown> | undefined;
    try {
      await bounded(wrote.ready);
      follower = transactSerializable(sql, (tx) =>
        link(observeTaskRead(tx, readBoard.release), right, left),
      ).then(
        () => 'linked',
        (error: unknown) => (isRecord(error) ? error.code : String(error)),
      );
      await bounded(readBoard.ready);
    } finally {
      release.release();
    }
    const [, followed] = await bounded(Promise.all([winner, follower]));
    record(
      'blockers: of two links set at once that would close a circle only the first stands [TASK-R110]',
      followed === 'TASK_DEPENDENCY_CYCLE' &&
        (await links(left)).join() === right &&
        (await links(right)).length === 0,
      `second=${String(followed)}`,
    );

    // ---- what the link is for: dispatch ------------------------------------
    // Three agents with one To do task each: two the manager links, one free.
    const [deployer, announcer, tidier] = runners;
    await sql`DELETE FROM app.project_agent_runs WHERE task_id = ${worked}`;
    await sql`UPDATE app.tasks SET assignee_type = NULL, assignee_id = NULL WHERE project_id = ${project} AND assignee_id = ANY(${[...runners]})`;
    const build = await task('Build', 'in_progress');
    const approve = await task('Approve the text', 'backlog');
    const deploy = await task('Deploy', 'todo', deployer);
    const announce = await task('Announce', 'todo', announcer);
    const tidy = await task('Tidy up', 'todo', tidier);
    await change(deploy, { add: [build] });
    await change(announce, { add: [approve] });
    await transactSerializable(sql, (tx) =>
      saveProjectDispatch(tx, owner, {
        projectId: project,
        dispatch: {
          enabled: true,
          agents: [...runners],
          maxConcurrentRuns: 3,
          statuses: ['todo'],
          assignment: 'assigned',
          admission: { preset: 'default', startSpacingSeconds: 0 },
        },
        expectedHash: null,
      }),
    );
    const pass = async () =>
      (
        await runDispatchPass(
          sql,
          { organizationId: orgId, projectId: project, trigger: 'manual' },
          {
            askHost: () =>
              Promise.resolve({
                admitted: true,
                retryAfterMs: null,
                reason: null,
                evidence: { stand_in: 'admit' },
              }),
          },
        )
      )?.started.map((start) => start.taskId);
    const whileOpen = [await pass(), await pass()];
    await transactSerializable(sql, (tx) =>
      updateTaskStatus(tx, owner, build, 'done'),
    );
    const afterDone = await pass();
    await transactSerializable(sql, (tx) =>
      updateTaskStatus(tx, owner, approve, 'cancelled'),
    );
    const afterCancelled = await pass();
    record(
      'blockers: dispatch starts the free task and leaves the linked To do tasks alone, then starts each once its blocker is done, or cancelled [TASK-R110]',
      JSON.stringify([...whileOpen, afterDone, afterCancelled]) ===
        JSON.stringify([[tidy], [], [deploy], [announce]]),
      `tidy=${tidy} deploy=${deploy} announce=${announce} while open=${JSON.stringify(whileOpen)} done=${JSON.stringify(afterDone)} cancelled=${JSON.stringify(afterCancelled)}`,
    );
  } finally {
    await sql`UPDATE app.project_dispatch SET enabled = false WHERE project_id = ${project}`;
    await restoreQuota();
    await releaseJobs();
    await sql`DELETE FROM app.sandbox_session_tokens WHERE token_hash = ANY(${hashes})`;
    await sql`DELETE FROM app.sandbox_sessions WHERE session_id = ${sessionId}`;
    await sql`DELETE FROM app.projects WHERE id = ANY(${[project, neighbour, foreignProject]})`;
    await fx.teardownUsers();
  }
}
