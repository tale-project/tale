import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Sql } from 'postgres';

import type { RecordCheck } from '../../integration-lane-helpers.ts';
import { clearOrgConfigCaches } from '../../lib/org-config.ts';
import { isDirectCallLease } from '../governance/direct-calls.ts';
import { imageReadMeter } from './image-read-meter.ts';

/**
 * Real Postgres proof of the meter a chat turn's picture reads go through
 * (`CHAT-R52`): a read is held as the person's, with the key that sent the
 * message and the chat's project, and booked once under the person, the key
 * and the project with the lane's own label, `image-read`; a read that
 * reported nothing is released and books nothing; and a limit that binds the
 * person or the key refuses the read before any model is asked — the turn
 * the read belongs to goes on without it.
 *
 * `ctx` is the suite's owner. The lane makes its own project, key identity
 * and model name, and removes them, its bookings and its budgets file.
 */
export async function checkImageReadMetering(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: RecordCheck,
): Promise<void> {
  const { orgId, userId } = ctx;
  const suffix = randomUUID().slice(0, 8);
  const model = `itest-vision-${suffix}`;
  const apiKeyId = `itest-key-${suffix}`;
  const now = Date.now();
  const [org] = await sql<{ slug: string }[]>`
    SELECT "slug" FROM "organization" WHERE "id" = ${orgId}
  `;
  const governanceDir = path.join(
    process.env.TALE_CONFIG_DIR ?? '',
    org?.slug ?? '',
    'governance',
  );
  const budgetsFile = path.join(governanceDir, 'budgets.yml');
  const budgetsBefore = await readFile(budgetsFile, 'utf8').catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return null;
      throw error;
    },
  );
  const [project] = await sql<{ id: string }[]>`
    INSERT INTO app.projects (
      org_id, name, key, team_ids, team_id, shared_with_team_ids,
      created_by, created_at_ms, updated_at_ms
    ) VALUES (
      ${orgId}, ${`Image reads ${suffix}`}, ${`IR${suffix.slice(0, 4)}`},
      ${[]}, ${null}, ${[]}, ${userId}, ${now}, ${now}
    )
    RETURNING id
  `;
  const projectId = project?.id ?? '';

  const subject = {
    userId,
    agentSlug: 'image-read',
    apiKeyId,
    projectIds: [projectId],
  };
  const keyed = imageReadMeter(sql, { organizationId: orgId, subject });
  const unkeyed = imageReadMeter(sql, {
    organizationId: orgId,
    subject: { userId, agentSlug: 'image-read', projectIds: [projectId] },
  });
  const call = {
    provider: 'itest',
    model,
    promptTokens: 4_096,
    maxOutputTokens: 2_500,
  };
  const usage = {
    provider: 'itest',
    model,
    inputTokens: 1_800,
    outputTokens: 400,
  };
  const budget = async (rule: string[]): Promise<void> => {
    await mkdir(governanceDir, { recursive: true });
    await writeFile(
      budgetsFile,
      ['enabled: true', 'rules:', ...rule].join('\n'),
    );
    clearOrgConfigCaches();
  };
  const booked = () =>
    sql<
      {
        userId: string;
        apiKeyId: string | null;
        provider: string | null;
        requests: number;
        inputTokens: number;
        outputTokens: number;
      }[]
    >`
      SELECT user_id AS "userId", api_key_id AS "apiKeyId", provider,
             request_count::float8 AS requests,
             input_tokens::float8 AS "inputTokens",
             output_tokens::float8 AS "outputTokens"
      FROM app.usage_ledger
      WHERE org_id = ${orgId} AND agent_slug = 'image-read'
        AND model = ${model} AND granularity = 'monthly'
    `;

  try {
    // No budget binds the organization (a budgets file left by an earlier
    // lane is set aside): the read is recorded on a row that holds nothing,
    // and booked from that row — once, however often its settle is replayed.
    if (budgetsBefore !== null) {
      await unlink(budgetsFile);
      clearOrgConfigCaches();
    }
    const first = await keyed.open(call);
    const leaseRows =
      first === null
        ? []
        : await sql<
            {
              sessionId: string;
              status: string;
              userId: string | null;
              agentSlug: string | null;
              apiKeyId: string | null;
              projectIds: string[] | null;
              modelRef: string | null;
              budgetCents: number | null;
            }[]
          >`
            SELECT session_id AS "sessionId", status, user_id AS "userId",
                   agent_slug AS "agentSlug", api_key_id AS "apiKeyId",
                   project_ids AS "projectIds", model_ref AS "modelRef",
                   budget_cents AS "budgetCents"
            FROM app.sandbox_session_ops
            WHERE org_id = ${orgId} AND kind = 'direct-call'
              AND model_ref = ${`itest/${model}`}
          `;
    if (first !== null) {
      await keyed.settle(first.lease, usage);
      await keyed.settle(first.lease, usage);
    }
    const afterSettle = await booked();
    const [projectBucket] = await sql<{ requests: number }[]>`
      SELECT request_count::float8 AS requests FROM app.project_usage
      WHERE org_id = ${orgId} AND project_id = ${projectId}
        AND granularity = 'monthly'
    `;
    record(
      'image reads: a read is held as the person’s and booked once under the person, the key and the project, labelled image-read [CHAT-R52]',
      first !== null &&
        leaseRows.length === 1 &&
        leaseRows[0]?.sessionId === 'direct-call:image-read' &&
        leaseRows[0].userId === userId &&
        leaseRows[0].agentSlug === 'image-read' &&
        leaseRows[0].apiKeyId === apiKeyId &&
        leaseRows[0].projectIds?.join() === projectId &&
        leaseRows[0].budgetCents === null &&
        afterSettle.length === 1 &&
        afterSettle[0]?.userId === userId &&
        afterSettle[0].apiKeyId === apiKeyId &&
        afterSettle[0].provider === 'itest' &&
        afterSettle[0].requests === 1 &&
        afterSettle[0].inputTokens === 1_800 &&
        afterSettle[0].outputTokens === 400 &&
        projectBucket?.requests === 1,
      `admitted=${first !== null} op=${JSON.stringify(leaseRows)} (want one row on direct-call:image-read: the member, image-read, the key, the project, no hold while no budget binds) ledger=${JSON.stringify(afterSettle)} (want one row: the member, the key, 1 request, 1800/400 tokens, settled twice) project bucket=${projectBucket?.requests} (want 1)`,
    );

    // A read that reported no usage is closed without a booking.
    const quiet = await keyed.open(call);
    if (quiet !== null) await keyed.release(quiet.lease);
    const [quietRow] = await sql<{ status: string }[]>`
      SELECT status FROM app.sandbox_session_ops
      WHERE org_id = ${orgId} AND kind = 'direct-call'
        AND exec_id = ${
          quiet !== null && isDirectCallLease(quiet.lease)
            ? quiet.lease.execId
            : ''
        }
    `;
    const afterRelease = await booked();
    record(
      'image reads: a read that reported no usage is released and books nothing [CHAT-R52]',
      quiet !== null &&
        quietRow?.status === 'cancelled' &&
        afterRelease[0]?.requests === 1,
      `admitted=${quiet !== null} status=${quietRow?.status} (want cancelled) ledger requests=${afterRelease[0]?.requests} (want still 1)`,
    );

    // The key's own cap binds the reads it sent. The first read above booked
    // one of its two requests: the next read takes the other, and the one
    // after it is refused — while the same member, reading with no key, is
    // still admitted.
    await budget([
      '  - scope: apiKey',
      `    apiKeyId: ${apiKeyId}`,
      '    period: monthly',
      '    maxRequests: 2',
    ]);
    const underKeyCap = await keyed.open(call);
    if (underKeyCap !== null) await keyed.settle(underKeyCap.lease, usage);
    const overKeyCap = await keyed.open(call);
    const withoutKey = await unkeyed.open(call);
    if (withoutKey !== null) await unkeyed.release(withoutKey.lease);
    record(
      'image reads: a limit on the key that sent the message refuses the read beyond it, and only for that key [CHAT-R52]',
      underKeyCap !== null && overKeyCap === null && withoutKey !== null,
      `under the cap admitted=${underKeyCap !== null}, beyond it admitted=${overKeyCap !== null} (want refused), the same member with no key admitted=${withoutKey !== null} (want admitted)`,
    );

    // The person's own cap binds every read made for them.
    await budget([
      '  - scope: user',
      `    scopeId: ${userId}`,
      '    period: monthly',
      '    maxRequests: 0',
    ]);
    const overPersonalCap = await unkeyed.open(call);
    if (overPersonalCap !== null) await unkeyed.release(overPersonalCap.lease);
    record(
      'image reads: a limit on the person refuses their read before any model is asked [CHAT-R52]',
      overPersonalCap === null,
      `admitted=${overPersonalCap !== null} (want refused)`,
    );
  } finally {
    await sql`
      DELETE FROM app.usage_ledger
      WHERE org_id = ${orgId} AND model = ${model}
    `;
    await sql`
      DELETE FROM app.project_usage
      WHERE org_id = ${orgId} AND project_id = ${projectId}
    `;
    await sql`
      DELETE FROM app.sandbox_session_ops
      WHERE org_id = ${orgId} AND kind = 'direct-call'
        AND model_ref = ${`itest/${model}`}
    `;
    await sql`DELETE FROM app.projects WHERE id = ${projectId}`;
    if (budgetsBefore === null) {
      await unlink(budgetsFile).catch((error: unknown) => {
        console.warn('[itest] image reads: budgets file not removed', error);
      });
    } else {
      await writeFile(budgetsFile, budgetsBefore);
    }
    clearOrgConfigCaches();
  }
}
