/**
 * What the turns of one harness conversation book, on real PostgreSQL. The
 * harness here (Qwen Code) says one thing at a turn's end: the running total
 * of the whole conversation. So every turn is worth what the total grew by —
 * nothing when the vendor refused it — and a total that also holds a turn
 * nobody can account for is not used. The second check reads where the
 * records of a conversation are to be gone on from, whichever way its turns
 * before were counted.
 */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';

import { AWAITING_ROOM_RESULT_STATUS } from '../../core/sandbox/session_constants.ts';
import { jsonParam } from '../../db/sql.ts';
import { settleCostFreeTurn } from './spend-settlement.ts';
import { reserveTurnBudget } from './turn-budget.ts';
import { readEarlierTurns } from './turn-usage.ts';

export async function checkConversationUsage(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const { orgId, userId } = ctx;
  const suffix = randomUUID().slice(0, 8);
  const sessionId = `pa-itest-usage-${suffix}`;
  const start = Date.now() - 60 * 60_000;
  let minutes = 0;
  /** A subscription turn's op row, as its host opens it. */
  const open = async (agentSlug: string): Promise<string> => {
    const execId = randomUUID();
    const allowed = await reserveTurnBudget(sql, {
      organizationId: orgId,
      sessionId,
      execId,
      kind: 'task-agent',
      harness: 'qwen-code',
      defaultBudgetCents: 0,
      costFree: true,
      subject: { userId, agentSlug },
    });
    if (!allowed.allowed) throw new Error('itest: usage turn refused');
    minutes += 1;
    await sql`
      UPDATE app.sandbox_session_ops SET started_at_ms = ${start + minutes * 60_000}
      WHERE session_id = ${sessionId} AND exec_id = ${execId}
    `;
    return execId;
  };
  const end = (execId: string, conversationId: string, total: number) =>
    settleCostFreeTurn(sql, {
      sessionId,
      execId,
      conversationId,
      streamed: {
        conversationUsage: [
          { inputTokens: total * 10, outputTokens: total, reasoningTokens: 1 },
        ],
      },
    });
  const booked = async (agentSlug: string) => {
    const [row] = await sql<{ requests: number; tokens: number }[]>`
      SELECT sum(request_count)::float8 AS requests,
             sum(total_tokens)::float8 AS tokens
      FROM app.usage_ledger
      WHERE org_id = ${orgId} AND agent_slug = ${agentSlug}
        AND granularity = 'monthly'
    `;
    return row;
  };

  try {
    const agent = `itest-conversation-${suffix}`;
    const conversation = randomUUID();
    await end(await open(agent), conversation, 100);
    const first = await booked(agent);
    // The vendor refused it: the total is the first turn's.
    await end(await open(agent), conversation, 100);
    const refused = await booked(agent);
    // A start the sandbox had no room for never ran.
    const parked = await open(agent);
    await sql`
      UPDATE app.sandbox_session_ops SET
        status = 'cancelled', spend_settled_at_ms = ${Date.now()},
        agent_result_status = ${AWAITING_ROOM_RESULT_STATUS}
      WHERE session_id = ${sessionId} AND exec_id = ${parked}
    `;
    await end(await open(agent), conversation, 150);
    const third = await booked(agent);

    // The release before kept no account of what a turn used.
    const olderAgent = `itest-older-${suffix}`;
    const older = randomUUID();
    const before = await open(olderAgent);
    await sql`
      UPDATE app.sandbox_session_ops SET
        agent_session_id = ${older}, spend_settled_at_ms = ${Date.now()}
      WHERE session_id = ${sessionId} AND exec_id = ${before}
    `;
    await end(await open(olderAgent), older, 9_000);
    const unknown = await booked(olderAgent);

    record(
      'turn usage: a turn of a conversation books what its running total grew by — nothing when the vendor refused it, and nothing of a total that holds a turn nobody can account for [GOV-R27]',
      first?.requests === 1 &&
        first.tokens === 1_100 &&
        refused?.requests === 2 &&
        refused.tokens === 1_100 &&
        third?.requests === 3 &&
        third.tokens === 1_650 &&
        unknown?.requests === 1 &&
        unknown.tokens === 0,
      `first=${JSON.stringify(first)} (want 1 request, 1100 tokens) refused=${JSON.stringify(refused)} (want 2, 1100) third=${JSON.stringify(third)} (want 3, 1650) after the release before=${JSON.stringify(unknown)} (want 1, 0)`,
    );

    // Three turns of one conversation: read from the harness's records,
    // served by the gateway, and cut short with nobody to count it.
    const mixed = randomUUID();
    const turn = async (facts: {
      cursor?: string;
      key?: string;
      report?: object;
    }) => {
      const execId = await open(`itest-mixed-${suffix}`);
      await sql`
        UPDATE app.sandbox_session_ops SET
          usage_conversation_id = ${mixed},
          usage_cursor = ${facts.cursor ?? null},
          usage_report = ${jsonParam(sql, facts.report)},
          minted_key_id = ${facts.key ?? null},
          key_revoked_at_ms = ${facts.key === undefined ? null : Date.now()},
          spend_settled_at_ms = ${Date.now()}
        WHERE session_id = ${sessionId} AND exec_id = ${execId}
      `;
      return start + minutes * 60_000;
    };
    const next = () =>
      readEarlierTurns(sql, {
        sessionId,
        execId: 'the-next-turn',
        conversationId: mixed,
        startedAtMs: start + (minutes + 1) * 60_000,
      });
    const now = () => start + (minutes + 1) * 60_000;
    const report = {
      models: [{ model: 'm', inputTokens: 10, outputTokens: 1 }],
    };
    await turn({ cursor: 'read-to-here', report });
    const afterRead = { got: await next(), sinceMs: now() };
    const cutShort = await turn({});
    const afterCut = { got: await next(), sinceMs: cutShort };
    await turn({ key: 'vk-itest', report });
    const afterGateway = { got: await next(), sinceMs: now() };
    record(
      'turn usage: a conversation’s records are read on from the last turn that was counted, whichever way it was [GOV-R27]',
      afterRead.got.cursor === 'read-to-here' &&
        afterRead.got.sinceMs === afterRead.sinceMs &&
        afterRead.got.booked?.length === 1 &&
        afterCut.got.cursor === 'read-to-here' &&
        afterCut.got.sinceMs === afterCut.sinceMs &&
        afterGateway.got.cursor === undefined &&
        afterGateway.got.sinceMs === afterGateway.sinceMs &&
        afterGateway.got.booked?.length === 2,
      `after a read=${JSON.stringify(afterRead)} after a cut turn=${JSON.stringify(afterCut)} after the gateway's=${JSON.stringify(afterGateway)}`,
    );
  } finally {
    await sql`DELETE FROM app.sandbox_session_ops WHERE session_id = ${sessionId}`;
  }
}
