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
  totalUsage,
  type ModelUsage,
  type UsageReport,
} from '../../../lib/shared/pricing/usage-report.ts';
import { OPENROUTER_PROVIDER } from '../../core/lib/providers/price_overlay.ts';
import { readHarnessRecords } from '../../core/node_only/sandbox/harness_records.ts';
import {
  gatewayRecordProvider,
  type GatewayCall,
} from '../../core/node_only/sandbox/llm_gateway_admin.ts';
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
 */

/** The turns before this one in the same harness conversation. */
export interface EarlierTurns {
  /** There was one, or there may have been: the conversation is older than
   * the turn. */
  resumed: boolean;
  /** Where the last read of the harness's records stopped. */
  cursor: string | null;
  /** What each of them booked. */
  reports: UsageReport[];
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
  if (args.conversationId === null) {
    return { resumed: false, cursor: null, reports: [] };
  }
  // A turn that names no conversation counts as one that may have been in
  // this one: it ended before its harness announced it, or it ran before
  // the row could say.
  const rows = await sql<
    { known: boolean; cursor: string | null; report: unknown }[]
  >`
    SELECT coalesce(usage_conversation_id, agent_session_id) IS NOT NULL
             AS "known",
           usage_cursor AS "cursor", usage_report AS "report"
    FROM app.sandbox_session_ops
    WHERE session_id = ${args.sessionId}
      AND coalesce(usage_conversation_id, agent_session_id,
        ${args.conversationId}) = ${args.conversationId}
      AND exec_id <> ${args.execId}
      AND harness IS NOT NULL
      AND started_at_ms <= ${args.startedAtMs}
    ORDER BY started_at_ms DESC
  `;
  const known = rows.filter((row) => row.known);
  return {
    resumed: rows.length > 0,
    cursor: known.find((row) => row.cursor !== null)?.cursor ?? null,
    reports: known.flatMap((row) => {
      const report = readUsageReport(row.report);
      return report === undefined ? [] : [report];
    }),
  };
}

/** `usage` without the part `earlier` had already counted. */
function without(
  usage: ModelUsage,
  earlier: readonly ModelUsage[],
): ModelUsage {
  const rest: ModelUsage = { ...usage };
  for (const known of earlier) {
    for (const key of [
      'inputTokens',
      'outputTokens',
      'cachedInputTokens',
      'cacheWriteInputTokens',
      'cacheWrite1hInputTokens',
      'reasoningTokens',
    ] as const) {
      const value = rest[key];
      if (value !== undefined)
        rest[key] = Math.max(0, value - (known[key] ?? 0));
    }
  }
  return rest;
}

/**
 * What the harness itself said the turn used. A conversation's running total
 * is the whole answer on its first turn; on a later one, what the turns
 * before it booked comes off first. A harness that says both (Claude Code:
 * its own figures leave subagents and compactions out, the total has them) is
 * believed on whichever is more — the total can only have been started over.
 */
export function streamUsage(
  streamed: StreamedUsage,
  earlier: Pick<EarlierTurns, 'reports'>,
): UsageReport | undefined {
  const own =
    streamed.usageTotals === undefined
      ? undefined
      : modelsOf(streamed.usageTotals);
  const conversation = streamed.conversationUsage?.map((usage) =>
    without(
      usage,
      earlier.reports.flatMap((report) =>
        report.models.filter(
          (known) =>
            usage.model === undefined ||
            known.model === undefined ||
            known.model === usage.model,
        ),
      ),
    ),
  );
  const candidates = [own, conversation].flatMap((models) => {
    const used = models?.filter((usage) => !isEmptyUsage(usage)) ?? [];
    return used.length > 0 ? [{ models: used }] : [];
  });
  return candidates.toSorted((a, b) => tokensOf(b) - tokensOf(a))[0];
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
 * this turn alone, so the fuller one is taken; a conversation's running total
 * is asked only where the records are silent.
 */
export function unmeteredUsage(
  records: UsageReport | undefined,
  streamed: StreamedUsage,
  earlier: Pick<EarlierTurns, 'reports'>,
): UsageReport | undefined {
  if (records === undefined || tokensOf(records) === 0) {
    return streamUsage(streamed, earlier);
  }
  const own =
    streamed.usageTotals === undefined
      ? undefined
      : streamUsage({ usageTotals: streamed.usageTotals }, earlier);
  return own !== undefined && tokensOf(own) > tokensOf(records) ? own : records;
}

function tokensOf(report: UsageReport): number {
  const total = totalUsage(report);
  return total.inputTokens + total.outputTokens;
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
    startedAtMs: number;
  },
  earlier: EarlierTurns,
  streamed: StreamedUsage,
): Promise<{ report: UsageReport; cursor?: string } | null> {
  if (turn.harness === null || turn.conversationId === null) return null;
  const from: RecordsStart = {
    ...(earlier.cursor !== null
      ? { cursor: earlier.cursor }
      : earlier.resumed
        ? { startedAgoMs: Date.now() - turn.startedAtMs }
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
