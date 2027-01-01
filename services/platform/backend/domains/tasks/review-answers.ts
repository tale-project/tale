import type { Sql, TransactionSql } from 'postgres';

import { toJson } from '../../db/sql.ts';

/**
 * Which run carries the answer to a review of its task, as the review itself
 * records it: the answer to what the task's run asked (`questionAnswer`,
 * written here), or the repair of a result its reviewer sent back
 * (`repairDispatch`, `review-repair.ts`).
 *
 * Both are starts by another agent, and the run's own row does not tell them
 * from one that hands the agent new work: a start withdraws the review a
 * question waited at either way. A standing role needs the difference
 * (`beginsRoleWork`): an answer goes on in the conversation that asked, and
 * new work begins one of its own.
 */

/** Record that `runId` carries the answer to the question that waited at this
 * review — in the transaction that starts the run, so neither stands alone. */
export async function recordQuestionAnswer(
  tx: TransactionSql,
  args: {
    organizationId: string;
    taskId: string;
    approvalId: string;
    runId: string;
  },
): Promise<void> {
  await tx`
    UPDATE app.approvals SET
      metadata = coalesce(metadata, '{}'::jsonb) || ${tx.json(
        toJson({
          questionAnswer: { runId: args.runId, answeredAt: Date.now() },
        }),
      )}
    WHERE id = ${args.approvalId} AND org_id = ${args.organizationId}
      AND resource_type = 'task_review' AND resource_id = ${args.taskId}
  `;
}

/** The ones of these runs that carry the answer to a review of their task. */
export async function runsAnsweringReviews(
  sql: Sql,
  args: {
    organizationId: string;
    taskId: string;
    runIds: readonly string[];
  },
): Promise<ReadonlySet<string>> {
  if (args.runIds.length === 0) return new Set();
  const runIds = [...args.runIds];
  const rows = await sql<{ question: string | null; repair: string | null }[]>`
    SELECT metadata -> 'questionAnswer' ->> 'runId' AS question,
           metadata -> 'repairDispatch' ->> 'runId' AS repair
    FROM app.approvals
    WHERE org_id = ${args.organizationId} AND resource_type = 'task_review'
      AND resource_id = ${args.taskId}
      AND (metadata -> 'questionAnswer' ->> 'runId' = ANY(${runIds})
        OR metadata -> 'repairDispatch' ->> 'runId' = ANY(${runIds}))
  `;
  const answering = new Set<string>();
  for (const { question, repair } of rows) {
    if (question !== null) answering.add(question);
    if (repair !== null) answering.add(repair);
  }
  return answering;
}
