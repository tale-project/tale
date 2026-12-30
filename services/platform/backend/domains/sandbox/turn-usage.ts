import type { Sql } from 'postgres';

import type { RecordsStart } from '../../../lib/harnesses/records.ts';
import type {
  HarnessUsageTotals,
  StreamedUsage,
} from '../../../lib/harnesses/types.ts';
import { tokenCostCents } from '../../../lib/shared/pricing/token-cost.ts';
import {
  isEmptyUsage,
  readUsageReport,
  tokensIn,
  totalUsage,
  usageBeyond,
  type ModelUsage,
  type UsageReport,
} from '../../../lib/shared/pricing/usage-report.ts';
import { OPENROUTER_PROVIDER } from '../../core/lib/providers/price_overlay.ts';
import { readHarnessRecords } from '../../core/node_only/sandbox/harness_records.ts';
import {
  gatewayRecordProvider,
  type GatewayCall,
} from '../../core/node_only/sandbox/llm_gateway_admin.ts';
import { AWAITING_ROOM_RESULT_STATUS } from '../../core/sandbox/session_constants.ts';
import { catalogPricingOf } from '../chat/store.ts';

/**
 * What a managed turn used, from the best record there is of it. No harness
 * can be taken at its word: some leave their subagents out, some repeat every
 * turn the conversation had before, one counts no thinking. So, in order:
 *
 *  1. a turn the sandbox gateway served: the gateway's own log, one row per
 *     call with the vendor's counts and what the call cost
 *     ({@link gatewayUsage}) — the same whichever harness ran;
 *  2. a turn on a subscription or a device's own sign-in, which no meter of
 *     ours sees: the records the harness keeps of its calls
 *     ({@link readTurnRecords});
 *  3. neither: what the harness said on its stream, less what the
 *     conversation had used before ({@link streamUsage}).
 *
 * A log or a record that was read and shows no call is an answer too: the
 * turn used nothing. Its stream may say otherwise, because a harness closes a
 * turn the vendor refused with the total of the whole conversation.
 */

/** What is known of the other turns in the same harness conversation. */
export interface EarlierTurns {
  /** A later turn was counted already, and this one's calls with it: a turn
   * whose host died is booked long after the one that took over. */
  taken?: true;
  /** Where the last read of the harness's records stopped, when no turn since
   * was counted from another source. */
  cursor?: string;
  /** When the first turn began that nobody has counted, by the server's
   * clock. Left out for a conversation that began with this turn. */
  sinceMs?: number;
  /** What each of them booked; left out when one of them cannot say. */
  booked?: UsageReport[];
}

interface EarlierTurn {
  /** It ran in this conversation. One that names none may have: it ended
   * before its harness announced it, or it ran before the row could say. */
  known: boolean;
  /** This release followed it: the release before kept neither what a turn
   * used nor how far its records were read. */
  followed: boolean;
  /** It ran on a gateway key, so the gateway's log counts it. */
  metered: boolean;
  settled: boolean;
  cursor: string | null;
  report: unknown;
  startedAtMs: number;
}

export async function readEarlierTurns(
  sql: Sql,
  args: {
    sessionId: string;
    execId: string;
    conversationId: string | null;
    startedAtMs: number;
  },
): Promise<EarlierTurns> {
  const { conversationId, startedAtMs } = args;
  if (conversationId === null) return {};
  // A start the sandbox had no room for never ran.
  const rows = await sql<EarlierTurn[]>`
    SELECT coalesce(usage_conversation_id, agent_session_id) IS NOT NULL
             AS "known",
           usage_conversation_id IS NOT NULL AS "followed",
           minted_key_id IS NOT NULL AS "metered",
           spend_settled_at_ms IS NOT NULL AS "settled",
           usage_cursor AS "cursor", usage_report AS "report",
           started_at_ms::float8 AS "startedAtMs"
    FROM app.sandbox_session_ops
    WHERE session_id = ${args.sessionId}
      AND coalesce(usage_conversation_id, agent_session_id,
        ${conversationId}) = ${conversationId}
      AND exec_id <> ${args.execId}
      AND harness IS NOT NULL
      AND agent_result_status IS DISTINCT FROM ${AWAITING_ROOM_RESULT_STATUS}
    ORDER BY started_at_ms DESC
  `;
  const turns = rows.map((row) =>
    Object.assign(row, { report: readUsageReport(row.report) }),
  );
  const taken = turns.some(
    (turn) =>
      turn.known &&
      turn.startedAtMs > startedAtMs &&
      (turn.cursor !== null || turn.report !== undefined),
  );
  const before = turns.filter((turn) => turn.startedAtMs <= startedAtMs);
  const booked = bookedBy(before);
  return {
    ...(taken ? { taken } : {}),
    ...uncountedSince(before, startedAtMs),
    ...(booked !== undefined ? { booked } : {}),
  };
}

type ReadEarlierTurn = Omit<EarlierTurn, 'report'> & {
  report: UsageReport | undefined;
};

/**
 * Where the calls begin that nobody has counted, the latest turn first: after
 * the last read of the records, or after the last turn that was counted from
 * another source — the gateway's log, or its stream because a read had
 * failed. Its calls stand in the records as well. A turn nobody counted in
 * between (it was cancelled, and its records could not be read) is counted
 * with this one.
 */
function uncountedSince(
  turns: readonly ReadEarlierTurn[],
  startedAtMs: number,
): Pick<EarlierTurns, 'cursor' | 'sinceMs'> {
  let sinceMs = startedAtMs;
  for (const turn of turns) {
    if (!turn.known) continue;
    if (turn.cursor !== null) return { cursor: turn.cursor, sinceMs };
    const elsewhere =
      turn.metered ||
      !turn.followed ||
      (turn.report !== undefined && tokensIn(turn.report.models) > 0);
    if (elsewhere) return { sinceMs };
    sinceMs = turn.startedAtMs;
  }
  // Nobody counted any of them, so all of the conversation is still to be —
  // unless a turn that names none was the older part of it.
  return turns.every((turn) => turn.known) ? {} : { sinceMs };
}

/**
 * What each turn booked, or nothing when one cannot say: a turn of the
 * release before, one that names no conversation, one still to be booked. A
 * running total less only the turns that can would book the others again.
 */
function bookedBy(
  turns: readonly ReadEarlierTurn[],
): UsageReport[] | undefined {
  const booked: UsageReport[] = [];
  for (const turn of turns) {
    if (turn.report !== undefined) {
      const used = tokensIn(turn.report.models) > 0;
      if (used && !turn.known) return undefined;
      booked.push(turn.report);
    } else if (!turn.followed || !turn.settled) {
      return undefined;
    }
  }
  return booked;
}

/**
 * What the harness itself said the turn used. A conversation's running total
 * is the whole answer on its first turn; on a later one, what the turns
 * before it booked comes off first, and where that is not known the total is
 * not used at all. A harness that says both (Claude Code: its own figures
 * leave subagents and compactions out, the total has them) is believed on
 * whichever is more — the total can only have been started over.
 */
export function streamUsage(
  streamed: StreamedUsage,
  earlier: Pick<EarlierTurns, 'booked'>,
): UsageReport | undefined {
  const own =
    streamed.usageTotals === undefined ? [] : modelsOf(streamed.usageTotals);
  const conversation =
    streamed.conversationUsage === undefined || earlier.booked === undefined
      ? []
      : usageBeyond(
          streamed.conversationUsage,
          earlier.booked.flatMap((report) => report.models),
        );
  const fuller = tokensIn(conversation) > tokensIn(own) ? conversation : own;
  const models = fuller.filter((usage) => !isEmptyUsage(usage));
  return models.length === 0 ? undefined : { models };
}

function modelsOf(totals: HarnessUsageTotals): ModelUsage[] {
  const { models, costEstimateUsd: _estimate, ...counts } = totals;
  return models ?? [counts];
}

/**
 * What a turn no meter of ours saw used, by both accounts of it. The records
 * hold what the closing report leaves out — subagents, a turn that was
 * stopped — and the closing report can hold what the records do not: a last
 * line the process never wrote, a side call of the harness's own. Both count
 * this turn alone, so the fuller one is taken. A conversation's running total
 * is asked only where no records could be read: records that show no call say
 * that the turn made none.
 */
export function unmeteredUsage(
  records: UsageReport | undefined,
  streamed: StreamedUsage,
  earlier: Pick<EarlierTurns, 'booked'>,
): UsageReport | undefined {
  if (records === undefined) return streamUsage(streamed, earlier);
  const own =
    streamed.usageTotals === undefined
      ? undefined
      : streamUsage({ usageTotals: streamed.usageTotals }, {});
  return own !== undefined && tokensIn(own.models) > tokensIn(records.models)
    ? own
    : records;
}

/**
 * The harness's own record of the turn's calls, read out of its session.
 * `null` when there is none to read: the harness keeps none, the session is
 * gone, or the turn never became a conversation.
 */
export async function readTurnRecords(
  turn: {
    sessionId: string;
    harness: string | null;
    conversationId: string | null;
  },
  earlier: Pick<EarlierTurns, 'cursor' | 'sinceMs'>,
  streamed: StreamedUsage,
): Promise<{ report: UsageReport; cursor?: string } | null> {
  if (turn.harness === null || turn.conversationId === null) return null;
  const from: RecordsStart = {
    ...(earlier.cursor !== undefined ? { cursor: earlier.cursor } : {}),
    ...(earlier.sinceMs !== undefined
      ? { startedAgoMs: Date.now() - earlier.sinceMs }
      : {}),
    ...(streamed.conversationUsage !== undefined
      ? { latestTotal: streamed.conversationUsage }
      : {}),
  };
  const records = await readHarnessRecords({
    sessionId: turn.sessionId,
    harness: turn.harness,
    conversationId: turn.conversationId,
    from,
  });
  return records === null
    ? null
    : {
        report: { models: records.models },
        ...(records.cursor !== undefined ? { cursor: records.cursor } : {}),
      };
}

/**
 * A turn's calls as the gateway logged them, per model, each call kept so it
 * is priced at its own prompt's length. The cost is the gateway's — the
 * provider's own charge where it reports one — with one correction: a price
 * for prompts of a length the gateway has no field for is applied here.
 */
export async function gatewayUsage(
  sql: Sql,
  organizationId: string,
  calls: readonly GatewayCall[],
): Promise<UsageReport> {
  const byModel = new Map<string, GatewayCall[]>();
  for (const call of calls) {
    const key = `${gatewayRecordProvider(organizationId, call.record)}/${call.model}`;
    const known = byModel.get(key);
    if (known === undefined) byModel.set(key, [call]);
    else known.push(call);
  }
  const models: ModelUsage[] = [];
  for (const [key, group] of byModel) {
    const provider = key.slice(0, key.indexOf('/'));
    const model = key.slice(provider.length + 1);
    const pricing =
      provider === OPENROUTER_PROVIDER
        ? undefined
        : await catalogPricingOf(sql, { organizationId, provider, model });
    const longPrompts = Math.min(
      ...(pricing?.tiers ?? []).map((tier) => tier.abovePromptTokens),
    );
    const counts = group.map(
      ({ record: _record, model: _model, costCents: _cost, ...rest }) => rest,
    );
    models.push({
      ...totalUsage({ models: counts }),
      provider,
      model,
      calls: counts,
      costCents: group.reduce(
        (sum, call) =>
          sum +
          (call.inputTokens > longPrompts
            ? Math.max(call.costCents, tokenCostCents(call, pricing))
            : call.costCents),
        0,
      ),
    });
  }
  return { models };
}
