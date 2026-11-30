/**
 * A standing role that waits for work, against real PostgreSQL. Triage
 * runs every minute on the Fleet board and looks for an intake task on the
 * boards its dispatch serves. With none there its occurrence starts
 * nothing and reads as not started with nothing to do — the intake-labelled
 * task of the served board's own standing role is no work for it; with an
 * intake task on the served board, Triage starts on its own task; once the
 * label is gone from every served board it reads as waiting for a label no
 * board has.
 */

import { randomUUID } from 'node:crypto';

import { transactSerializable } from '@tale/shared/db/serializable';
import type { ProjectDispatch } from '@tale/shared/schemas/project-dispatch';
import type { Sql } from 'postgres';

import type { ProjectAuthContext } from '../projects/service.ts';
import { holdAgentJobs } from './delegated-start.integration.ts';
import { saveProjectDispatch } from './dispatch-config.ts';
import { runDispatchPass, type HostVerdict } from './dispatch-pass.ts';
import { raiseAgentWorkers } from './dispatch.integration.ts';

const ADMIT: HostVerdict = {
  admitted: true,
  retryAfterMs: null,
  reason: null,
  evidence: { stand_in: 'admit' },
};

export async function checkStandingRoleWaitsForWork(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const { orgId, userId } = ctx;
  const suffix = randomUUID().slice(0, 8);
  const fleet = randomUUID();
  const board = randomUUID();
  const router = randomUUID();
  const triageTask = randomUUID();
  const arrival = randomUUID();
  const boardRoleTask = randomUUID();
  const model = `itest-role-when-${suffix}`;
  const now = Date.now();
  const release = await holdAgentJobs(
    sql,
    `role_when_${suffix}`,
    [fleet, board],
    { extraQueues: ['tasks.dispatch_project', 'task.agent_park_wake'] },
  );
  const auth: ProjectAuthContext = {
    organizationId: orgId,
    userId,
    role: 'owner',
    teamIds: [],
  };
  const restoreQuota = await raiseAgentWorkers(sql, orgId, 4);
  try {
    for (const [id, name] of [
      [fleet, 'Fleet'],
      [board, 'Development'],
    ] as const) {
      await sql`
        INSERT INTO app.projects (id, org_id, name, created_by, created_at_ms, updated_at_ms)
        VALUES (${id}, ${orgId}, ${name}, ${userId}, ${now}, ${now})
      `;
    }
    await sql`
      INSERT INTO app.project_agents (id, org_id, project_id, name, harness,
        model, created_by, created_at_ms, updated_at_ms)
      VALUES (${router}, ${orgId}, ${fleet}, 'Router', 'codex', ${model},
        ${userId}, ${now}, ${now})
    `;
    const intake =
      (
        await sql<{ id: string }[]>`
          INSERT INTO app.task_labels (org_id, project_id, name, color,
            created_by, created_at_ms, updated_at_ms)
          VALUES (${orgId}, ${board}, 'intake', '#64748b', ${userId},
                  ${now}, ${now})
          RETURNING id
        `
      )[0]?.id ?? '';
    await sql`
      INSERT INTO app.tasks (id, org_id, project_id, title, status, priority,
        assignee_type, assignee_id, rank, created_by, created_by_type,
        created_at_ms, updated_at_ms)
      VALUES (${triageTask}, ${orgId}, ${fleet}, 'Triage', 'todo', NULL,
        'agent', ${router}, 'a', ${userId}, 'user', ${now}, ${now})
    `;
    // The served board's own standing role's task, in the column and with
    // the label Triage looks for: a role's task, never work for another.
    await sql`
      INSERT INTO app.tasks (id, org_id, project_id, title, status, priority,
        assignee_type, assignee_id, rank, label_ids, created_by,
        created_by_type, created_at_ms, updated_at_ms)
      VALUES (${boardRoleTask}, ${orgId}, ${board}, 'Development manager',
        'backlog', NULL, NULL, NULL, 'b', ARRAY[${intake}]::text[],
        ${userId}, 'user', ${now}, ${now})
    `;
    await sql`
      INSERT INTO app.project_dispatch (project_id, org_id, config, enabled,
        updated_by, created_at_ms, updated_at_ms)
      VALUES (${board}, ${orgId}, ${sql.json({
        enabled: false,
        agents: [],
        maxConcurrentRuns: 1,
        statuses: ['todo'],
        assignment: 'assigned',
        standingRoles: [
          {
            key: 'manager',
            taskId: boardRoleTask,
            agentId: router,
            cron: '0 * * * *',
            timezone: 'UTC',
          },
        ],
      })}, false, ${userId}, ${now}, ${now})
    `;
    // On the served board, in the column the role looks in, but without
    // the label it waits for.
    await sql`
      INSERT INTO app.tasks (id, org_id, project_id, title, status, priority,
        assignee_type, assignee_id, rank, created_by, created_by_type,
        created_at_ms, updated_at_ms)
      VALUES (${arrival}, ${orgId}, ${board}, 'Login page 500', 'backlog',
        NULL, NULL, NULL, 'a', ${userId}, 'user', ${now}, ${now})
    `;

    const dispatch: ProjectDispatch = {
      enabled: true,
      agents: [],
      maxConcurrentRuns: 1,
      statuses: ['todo'],
      assignment: 'assigned',
      sources: [{ projectId: board }],
      standingRoles: [
        {
          key: 'triage',
          taskId: triageTask,
          agentId: router,
          cron: '* * * * *',
          timezone: 'UTC',
          when: { statuses: ['backlog'], labels: { include: ['intake'] } },
        },
      ],
    };
    await transactSerializable(sql, (tx) =>
      saveProjectDispatch(tx, auth, {
        projectId: fleet,
        dispatch,
        expectedHash: null,
      }),
    );
    // A role decides nothing before its dispatch was saved: date the save
    // two minutes back so this minute's occurrence is due.
    await sql`
      UPDATE app.project_dispatch SET updated_at_ms = ${Date.now() - 120_000}
      WHERE project_id = ${fleet}
    `;
    const pass = () =>
      runDispatchPass(
        sql,
        { organizationId: orgId, projectId: fleet, trigger: 'manual' },
        { askHost: () => Promise.resolve(ADMIT) },
      );
    const roleRuns = () =>
      sql<{ id: string }[]>`
        SELECT id FROM app.project_agent_runs
        WHERE task_id = ${triageTask} AND status IN ('queued', 'running')
      `;
    const occurrences = () =>
      sql<{ at: number; outcome: string; reason: string | null }[]>`
        SELECT occurrence_at_ms::float8 AS at, outcome, reason
        FROM app.project_standing_role_occurrences
        WHERE project_id = ${fleet} AND role_key = 'triage'
        ORDER BY occurrence_at_ms
      `;

    // 1. No intake task on any board it serves but a standing role's own:
    // nothing starts.
    const idle = await pass();
    const idleOccurrences = await occurrences();
    record(
      'role when: an occurrence that finds no work, another board’s role task aside, starts nothing and reads as nothing to do [TASK-R88]',
      idle !== null &&
        idle.started.length === 0 &&
        idle.held.some(
          (held) => held.role === 'triage' && held.reason === 'nothing_to_do',
        ) &&
        (await roleRuns()).length === 0 &&
        idleOccurrences.length === 1 &&
        idleOccurrences[0]?.outcome === 'refused' &&
        idleOccurrences[0].reason === 'nothing_to_do',
      `pass=${JSON.stringify(idle)} occurrences=${JSON.stringify(idleOccurrences)}`,
    );

    // 2. The task on the served board gets the label, and the occurrence is
    // decided anew: Triage starts on its own task.
    await sql`
      UPDATE app.tasks SET label_ids = ARRAY[${intake}]::text[]
      WHERE id = ${arrival}
    `;
    await sql`
      DELETE FROM app.project_standing_role_occurrences
      WHERE project_id = ${fleet} AND role_key = 'triage'
    `;
    const busy = await pass();
    const busyOccurrences = await occurrences();
    record(
      'role when: an intake task on a board the dispatch serves starts the role [TASK-R88]',
      busy !== null &&
        busy.started.some(
          (start) => start.role === 'triage' && start.taskId === triageTask,
        ) &&
        (await roleRuns()).length === 1 &&
        busyOccurrences[0]?.outcome === 'started',
      `pass=${JSON.stringify(busy)} occurrences=${JSON.stringify(busyOccurrences)}`,
    );

    // 3. The label is renamed on the only board that had it: the role can
    // find no work, and the occurrence says why.
    await sql`
      UPDATE app.task_labels SET name = 'arrivals' WHERE id = ${intake}
    `;
    await sql`
      DELETE FROM app.project_standing_role_occurrences
      WHERE project_id = ${fleet} AND role_key = 'triage'
    `;
    const missing = await pass();
    const missingOccurrences = await occurrences();
    record(
      'role when: a role whose included label no served board has any more reads as waiting for that label [TASK-R88]',
      missing !== null &&
        missing.started.length === 0 &&
        missing.held.some(
          (held) =>
            held.role === 'triage' && held.reason === 'work_label_missing',
        ) &&
        missingOccurrences.length === 1 &&
        missingOccurrences[0]?.outcome === 'refused' &&
        missingOccurrences[0].reason === 'work_label_missing',
      `pass=${JSON.stringify(missing)} occurrences=${JSON.stringify(missingOccurrences)}`,
    );
  } finally {
    await sql`
      UPDATE app.project_dispatch SET enabled = false WHERE project_id = ${fleet}
    `;
    await sql`
      UPDATE app.project_agent_runs SET status = 'cancelled',
        settled_at_ms = ${Date.now()}, updated_at_ms = ${Date.now()}
      WHERE project_id = ${fleet} AND status IN ('queued', 'running')
    `;
    await restoreQuota();
    await release();
  }
}
