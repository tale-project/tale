/**
 * A task's provenance against real PostgreSQL (TASK-R89). The issue sync
 * creates a task from a GitHub issue that octocat opened, with no standing
 * on the repository: the task records the tracker and the author. A later
 * sync that names another author, an edit of the task and a direct write of
 * the column all leave it as it was recorded.
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { TaskExternalIssue } from '@tale/shared/schemas/task-external-issue';
import type { Sql } from 'postgres';

import type { WorkflowIssueInput } from '../../../lib/connectors/natives/platform-tasks.ts';
import { pgTaskStore } from '../connectors/task-store.ts';

export async function checkTaskProvenance(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const projectId = randomUUID();
  const now = Date.now();
  await sql`
    INSERT INTO app.projects (id, org_id, name, created_by, created_at_ms, updated_at_ms)
    VALUES (${projectId}, ${ctx.orgId}, 'Provenance proof', ${ctx.userId}, ${now}, ${now})
  `;
  const store = pgTaskStore(sql);
  const scope = {
    organizationId: ctx.orgId,
    projectId,
    caller: { kind: 'system' as const, reason: 'provenance proof' },
  };
  const source: TaskExternalIssue = {
    id: `provenance-${randomUUID()}`,
    title: 'Login page 500',
    description: 'It breaks.',
    url: 'https://github.com/example/web/issues/7',
    state: 'open',
    syncedAt: now,
    repositoryId: 4242,
    number: 7,
  };
  const issue = (author: WorkflowIssueInput['author']): WorkflowIssueInput => ({
    externalSystem: 'github',
    externalId: 'example/web#7',
    title: source.title,
    externalIssue: { ...source, syncedAt: Date.now() },
    ...(author !== undefined ? { author } : {}),
  });
  const provenanceOf = async () =>
    (
      await sql<{ provenance: unknown }[]>`
        SELECT provenance FROM app.tasks
        WHERE project_id = ${projectId} AND external_id = 'example/web#7'
      `
    )[0]?.provenance;
  const recorded = {
    system: 'github',
    author: { login: 'octocat', association: 'NONE' },
  };

  const [created] = await store.upsertIssues({
    ...scope,
    issues: [issue({ login: 'octocat', association: 'NONE' })],
  });
  const first = await provenanceOf();
  record(
    'task provenance: a task the issue sync creates records the tracker and who opened the issue [TASK-R89]',
    created?.created === true && isDeepStrictEqual(first, recorded),
    `created=${JSON.stringify(created)} provenance=${JSON.stringify(first)}`,
  );

  // A later sync that names another author reconciles the task and leaves
  // its provenance alone.
  await store.upsertIssues({
    ...scope,
    issues: [issue({ login: 'mallory', association: 'OWNER' })],
  });
  await sql`
    UPDATE app.tasks SET title = 'Login page 500 (triaged)',
      updated_at_ms = ${Date.now()}
    WHERE project_id = ${projectId} AND external_id = 'example/web#7'
  `;
  const kept = await provenanceOf();
  let refused = '';
  try {
    await sql`
      UPDATE app.tasks
      SET provenance = ${sql.json({ system: 'github', author: { login: 'mallory', association: 'OWNER' } })}
      WHERE project_id = ${projectId} AND external_id = 'example/web#7'
    `;
  } catch (error) {
    refused =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : String(error);
  }
  let cleared = '';
  try {
    await sql`
      UPDATE app.tasks SET provenance = NULL
      WHERE project_id = ${projectId} AND external_id = 'example/web#7'
    `;
  } catch (error) {
    cleared =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : String(error);
  }
  const after = await provenanceOf();
  record(
    'task provenance: no sync, edit or write changes it once recorded [TASK-R89]',
    isDeepStrictEqual(kept, recorded) &&
      refused === '23514' &&
      cleared === '23514' &&
      isDeepStrictEqual(after, recorded),
    `kept=${JSON.stringify(kept)} refused=${refused} cleared=${cleared} after=${JSON.stringify(after)}`,
  );
}
