import type { Sql, TransactionSql } from 'postgres';

import type { StreamedUsage } from '../../../lib/harnesses/types.ts';
import { modelKey } from '../../../lib/shared/pricing/model-key.ts';
import {
  isEmptyUsage,
  readUsageReport,
  storedUsageReport,
  type ModelUsage,
  type UsageReport,
} from '../../../lib/shared/pricing/usage-report.ts';
import {
  AUTOMATION_LLM_OP_KIND,
  AUTOMATION_LLM_LIFETIME_MS,
} from '../../core/automations/llm_budget.ts';
import {
  type GatewayKeySettlementOutcome,
  type GatewaySpendReading,
  settlementPending,
} from '../../core/node_only/sandbox/gateway_key_settlement.ts';
import {
  readGatewayCalls,
  readVirtualKeySpend,
  revokeVirtualKey,
} from '../../core/node_only/sandbox/llm_gateway_admin.ts';
import {
  settleTurnKey,
  type TurnKeySettlementPort,
  type TurnSpendRecorded,
} from '../../core/node_only/sandbox/turn_key_settlement.ts';
import { MODEL_API_OP_KIND } from '../../core/sandbox/session_constants.ts';
import { jsonParam } from '../../db/sql.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { incrementUsageLedger } from '../governance/service.ts';
import {
  resolveSessionOpAttribution,
  withSessionOpBillingProjects,
  splitModelRef,
  usageSourceOfOp,
} from './op-attribution.ts';
import {
  gatewayUsage,
  readEarlierTurns,
  readTurnRecords,
  streamUsage,
  unmeteredUsage,
} from './turn-usage.ts';

/**
 * The PG side of a turn's spend settlement: the durable facts on the op row
 * (`spend_settled_at_ms`, `key_revoked_at_ms`, `spent_cents`), the usage
 * ledger booking that rides the spend stamp, and the reconcile entry points
 * — the settle's retry job and the sandbox watchdog's sweep — that finish
 * what a host's own attempt could not. The choreography itself is the shared
 * `settleTurnKey`; this module only supplies its PG port.
 */

/** How long a finalized op's settlement may stay open before the watchdog
 * sweep picks it up — the host's own attempt and its scheduled retries get
 * this long first. */
const GATEWAY_KEY_RECONCILE_MIN_AGE_MS = 2 * 60_000;

/** How long after an op ended a zero gateway reading is taken for "not
 * booked yet" when the relay saw a priced answer (`expected_cents`): the
 * gateway books a call's cost after the answer has left, and a reading that
 * raced it would otherwise book nothing for good. Past this, the relay's own
 * figure is booked instead. */
export const ZERO_READING_GRACE_MS = 10 * 60_000;

/**
 * What an op's own row says about its spend beyond the gateway's figure —
 * written by a model-endpoint request when it ends (`domains/model_api/
 * metering.ts`; every other op leaves them NULL):
 *
 *  - `settleAfterMs`: no read before then — a request the watchdog closed
 *    because its process stopped beating may still hold its gateway call
 *    open, and the gateway books a whole answer only when the vendor
 *    answers;
 *  - `floorCents`: the least to book — an answer that ended early, whose
 *    partial usage the gateway drops;
 *  - `expectedCents`: a finished answer's reported usage at the catalog
 *    price — a zero reading while this is above zero is not final until
 *    {@link ZERO_READING_GRACE_MS} after the op ended.
 */
export interface SpendHints {
  settleAfterMs: number | null;
  floorCents: number | null;
  expectedCents: number | null;
  /** When the op ended — the grace's start. */
  finalizedAtMs: number | null;
}

export interface SessionOpSettlementRow {
  organizationId: string;
  kind: string;
  mintedKeyId: string | null;
  /** The hold the op took: 0 for a subscription turn's request, null when
   * it reserved nothing. */
  budgetCents: number | null;
  /** The figure an attempt has read off the key, booked or not. */
  spentCents: number | null;
  finalized: boolean;
  spendSettled: boolean;
  keyRevoked: boolean;
  hints: SpendHints;
  startedAtMs: number;
  reservedTokens: number | null;
}

/**
 * The gateway's reading as the op's own facts qualify it: not read yet
 * while a whole answer may still be generating, raised to the floor a
 * broken-off answer counted, held back while a priced answer reads 0 inside
 * the grace (then the relay's figure), and a key the gateway lost booked at
 * what the relay saw rather than at nothing.
 */
export function adjustSpendReading(
  reading: GatewaySpendReading,
  hints: SpendHints,
  now: number = Date.now(),
): GatewaySpendReading {
  if (hints.settleAfterMs !== null && now < hints.settleAfterMs) {
    return { status: 'unavailable' };
  }
  const floor = hints.floorCents ?? 0;
  const expected = hints.expectedCents ?? 0;
  if (reading.status === 'gone') {
    const local = Math.max(floor, expected);
    return local > 0 ? { status: 'ok', cents: local } : reading;
  }
  if (reading.status !== 'ok') return reading;
  if (reading.cents === 0 && expected > 0) {
    const endedAt = hints.finalizedAtMs ?? now;
    if (now - endedAt < ZERO_READING_GRACE_MS) return { status: 'unavailable' };
    return { status: 'ok', cents: Math.max(expected, floor) };
  }
  if (floor > reading.cents) return { status: 'ok', cents: floor };
  return reading;
}

async function readSessionOpSettlement(
  sql: Sql | TransactionSql,
  args: { sessionId: string; execId: string },
): Promise<SessionOpSettlementRow | null> {
  const rows = await sql<
    {
      organizationId: string;
      kind: string;
      mintedKeyId: string | null;
      finalizedAt: number | null;
      spendSettledAt: number | null;
      keyRevokedAt: number | null;
      settleAfter: number | null;
      floorCents: number | null;
      expectedCents: number | null;
      startedAtMs: number;
      budgetCents: number | null;
      spentCents: number | null;
      reservedTokens: number | null;
    }[]
  >`
    SELECT org_id AS "organizationId", kind,
           minted_key_id AS "mintedKeyId",
           finalized_at_ms::float8 AS "finalizedAt",
           spend_settled_at_ms::float8 AS "spendSettledAt",
           key_revoked_at_ms::float8 AS "keyRevokedAt",
           settle_after_ms::float8 AS "settleAfter",
           floor_cents::float8 AS "floorCents",
           expected_cents::float8 AS "expectedCents",
           started_at_ms::float8 AS "startedAtMs", budget_cents::float8 AS "budgetCents",
           spent_cents::float8 AS "spentCents",
           reserved_tokens::float8 AS "reservedTokens"
    FROM app.sandbox_session_ops
    WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    organizationId: row.organizationId,
    kind: row.kind,
    startedAtMs: row.startedAtMs,
    budgetCents: row.budgetCents,
    spentCents: row.spentCents,
    reservedTokens: row.reservedTokens,
    mintedKeyId: row.mintedKeyId,
    finalized: row.finalizedAt !== null,
    spendSettled: row.spendSettledAt !== null,
    keyRevoked: row.keyRevokedAt !== null,
    hints: {
      settleAfterMs: row.settleAfter,
      floorCents: row.floorCents,
      expectedCents: row.expectedCents,
      finalizedAtMs: row.finalizedAt,
    },
  };
}

/** How long after a turn ended the gateway may still be writing its calls to
 * the log: up to nine seconds observed on the pinned one. Before that, a log
 * that seems complete may lack a call that cost nothing. */
const CALL_LOG_LAG_MS = 12_000;
/** How long a turn's booking waits for a log that does not add up to what the
 * key spent, before it books by the best account there is. */
const CALL_LOG_GRACE_MS = 10 * 60_000;

interface SettledOpRow {
  organizationId: string;
  kind: string;
  harness: string | null;
  modelRef: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  usageReport: unknown;
  spentCents: number | null;
  /** A turn on a subscription or a device's own sign-in. */
  subscription: boolean;
  endedAtMs: number | null;
}

/** What a settled op's report says each model used and cost. The op's own
 * model — the one the turn was started on — comes first: it carries the
 * request, and whatever part of the spend no model is named for. */
function bookingsOf(
  op: SettledOpRow,
  report: UsageReport,
  spentCents: number,
): (ModelUsage & { costCents: number; requestCount: number })[] {
  const ref = op.modelRef !== null ? splitModelRef(op.modelRef) : null;
  const named = report.models.map((usage): ModelUsage => {
    const provider = usage.provider ?? ref?.provider;
    const model = usage.model ?? ref?.model;
    return {
      ...usage,
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  });
  const isOwn = (usage: ModelUsage) =>
    ref !== null &&
    usage.model !== undefined &&
    modelKey(usage.model) === modelKey(ref.model);
  const [first, ...others] = [
    ...named.filter(isOwn),
    ...named
      .filter((usage) => !isOwn(usage))
      .toSorted((x, y) => (y.costCents ?? 0) - (x.costCents ?? 0)),
  ];
  const elsewhere = others.reduce(
    (sum, usage) => sum + (usage.costCents ?? 0),
    0,
  );
  return [
    {
      ...(first ?? { inputTokens: 0, outputTokens: 0, ...ref }),
      costCents: Math.max(0, spentCents - elsewhere),
      requestCount: 1,
    },
    ...others.map((usage) =>
      Object.assign({}, usage, {
        costCents: usage.costCents ?? 0,
        // A turn is one request, however many models it called.
        requestCount: 0,
      }),
    ),
  ];
}

/**
 * Book a turn's spend: stamp the op row (`spent_cents`,
 * `spend_settled_at_ms`) and, in the same transaction, increment the org
 * usage ledger under the run's billing subject — the person (or the
 * automation sentinel) the run's starter names, the agent, and the API key
 * when a keyed door started it (`resolveSessionOpAttribution`) — one row per
 * model the turn used. The stamp is the idempotency gate — a replay (a
 * burned finalize claim, a reconcile after a partial attempt) finds the fact
 * closed and books nothing twice. The token counts are the caller's, else
 * the report the op row carries (a model-endpoint request writes what its
 * relay read when it ends, so the reconcile job and the sweep book them too).
 * It is booked on the day the turn ended, whenever it settles.
 */
export async function settleSessionOpSpend(
  sql: Sql,
  args: {
    sessionId: string;
    execId: string;
    /** `null` closes the fact without a figure (the key was gone before its
     * spend could be read). */
    spentCents: number | null;
    usage?: UsageReport;
    /** The harness conversation the turn ran in, and how far a read of its
     * records came. */
    conversationId?: string | null;
    usageCursor?: string;
  },
): Promise<'settled' | 'already_settled' | 'missing'> {
  const now = Date.now();
  return sql.begin(async (tx) => {
    const rows = await tx<SettledOpRow[]>`
      UPDATE app.sandbox_session_ops SET
        spent_cents = coalesce(${args.spentCents}::float8, spent_cents),
        usage_report = coalesce(
          ${jsonParam(tx, args.usage === undefined ? undefined : storedUsageReport(args.usage))},
          usage_report),
        usage_conversation_id = coalesce(
          ${args.conversationId ?? null}, usage_conversation_id),
        usage_cursor = coalesce(${args.usageCursor ?? null}, usage_cursor),
        spend_settled_at_ms = ${now}
      WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
        AND spend_settled_at_ms IS NULL
      RETURNING org_id AS "organizationId", kind, harness,
        model_ref AS "modelRef",
        input_tokens::float8 AS "inputTokens",
        output_tokens::float8 AS "outputTokens",
        usage_report AS "usageReport", spent_cents::float8 AS "spentCents",
        (minted_key_id IS NULL AND budget_cents = 0
          AND kind <> ${AUTOMATION_LLM_OP_KIND}) AS "subscription",
        finalized_at_ms::float8 AS "endedAtMs"
    `;
    const op = rows[0];
    if (op === undefined) {
      const exists = await tx<{ id: string }[]>`
        SELECT id FROM app.sandbox_session_ops
        WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
        LIMIT 1
      `;
      return exists.length > 0 ? 'already_settled' : 'missing';
    }
    const report = args.usage ??
      readUsageReport(op.usageReport) ?? {
        models: [
          {
            inputTokens: op.inputTokens ?? 0,
            outputTokens: op.outputTokens ?? 0,
          },
        ],
      };
    const counted = report.models.some((usage) => !isEmptyUsage(usage));
    // The caller's figure, else the one an earlier attempt kept.
    const spentCents = args.spentCents ?? op.spentCents;
    if (spentCents === null && !counted) return 'settled';
    const attributionArgs = {
      organizationId: op.organizationId,
      sessionId: args.sessionId,
      execId: args.execId,
      kind: op.kind,
    };
    const attribution = await withSessionOpBillingProjects(
      tx,
      attributionArgs,
      await resolveSessionOpAttribution(tx, attributionArgs),
    );
    if (attribution === null) {
      // The fact is closed either way (the figure is on the op row); what is
      // lost is the ledger attribution, which needs a run to charge.
      console.error(
        `[spend-settlement] op ${args.sessionId}/${args.execId} has no run to attribute its spend to — ${spentCents ?? 0} cents booked on the op row only`,
      );
      return 'settled';
    }
    for (const booking of bookingsOf(op, report, spentCents ?? 0)) {
      const { costCents, requestCount, calls, provider, model, ...counts } =
        booking;
      await incrementUsageLedger(tx, {
        organizationId: op.organizationId,
        userId: attribution.userId,
        ...(attribution.apiKeyId !== undefined
          ? { apiKeyId: attribution.apiKeyId }
          : {}),
        ...counts,
        ...(calls !== undefined ? { calls } : {}),
        ...(report.estimated === true ? { estimated: true } : {}),
        costEstimateCents: costCents,
        requestCount,
        billing: op.subscription ? 'subscription' : 'metered',
        source: usageSourceOfOp(op.kind),
        ...(op.harness !== null ? { runtime: op.harness } : {}),
        timestamp: op.endedAtMs ?? now,
        ...(attribution.agentSlug !== undefined
          ? { agentSlug: attribution.agentSlug }
          : {}),
        ...(attribution.projectIds !== undefined
          ? { projectIds: attribution.projectIds }
          : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
      });
    }
    return 'settled';
  });
}

interface OpenTurn {
  organizationId: string;
  kind: string;
  mintedKeyId: string | null;
  budgetCents: number | null;
  /** The figure an earlier attempt read and kept, and what the harness had
   * said the turn used. */
  spentCents: number | null;
  usageReport: unknown;
  harness: string | null;
  conversationId: string | null;
  startedAtMs: number;
  /** When its last call can have been made: the turn ended, or its key was
   * deleted under it. */
  endedAtMs: number | null;
}

/** An op whose spend is still to be booked, or nothing. */
async function readOpenTurn(
  sql: Sql,
  args: { sessionId: string; execId: string },
): Promise<OpenTurn | undefined> {
  const [op] = await sql<OpenTurn[]>`
    SELECT org_id AS "organizationId", kind,
           minted_key_id AS "mintedKeyId",
           budget_cents::float8 AS "budgetCents",
           spent_cents::float8 AS "spentCents",
           usage_report AS "usageReport", harness,
           coalesce(usage_conversation_id, agent_session_id)
             AS "conversationId",
           started_at_ms::float8 AS "startedAtMs",
           coalesce(finalized_at_ms, key_revoked_at_ms)::float8 AS "endedAtMs"
    FROM app.sandbox_session_ops
    WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
      AND spend_settled_at_ms IS NULL
    LIMIT 1
  `;
  return op;
}

/** What a turn's host knows about its use when it ends. */
export interface EndedTurn {
  sessionId: string;
  execId: string;
  /** What the harness said on its stream. */
  streamed?: StreamedUsage;
  /** The harness conversation, when the op row may not name it yet. */
  conversationId?: string;
}

/**
 * Book what a turn used, once. A subscription turn is booked by its harness's
 * own records ({@link settleCostFreeTurn}). One on a gateway key is booked
 * from the calls the gateway logged for that key: the figure and the
 * harness's account are kept on the op row first, so the key can be deleted
 * at once, and the booking follows when the log adds up to the figure, which
 * takes some seconds. Until then the answer is `pending`, and the op holds
 * what it spent, no longer its whole allowance.
 *
 * `spentCents` is `null` when the key was gone before its figure could be
 * read. The log outlives the key, so the calls it holds are then all there is
 * to go by. A request through the model endpoints needs no log: its relay
 * read the vendor's own counts off the one answer it is. A gateway that keeps
 * no log, or whose log never adds up, books the harness's account under the
 * gateway's figure.
 *
 * A key that spent nothing, and whose log shows no call, made none: the
 * vendor refused the turn. Whatever its harness said is then the
 * conversation's total, which the turns before have booked.
 */
export async function recordTurnSpend(
  sql: Sql,
  args: EndedTurn & { spentCents: number | null },
): Promise<TurnSpendRecorded> {
  const op = await readOpenTurn(sql, args);
  if (op === undefined) return 'booked';
  if (isCostFree(op)) {
    await settleCostFreeTurn(sql, args);
    return 'booked';
  }
  const spentCents = args.spentCents ?? op.spentCents;
  const conversationId = args.conversationId ?? op.conversationId;
  const book = async (cents: number | null, usage?: UsageReport) => {
    await settleSessionOpSpend(sql, {
      sessionId: args.sessionId,
      execId: args.execId,
      spentCents: cents,
      conversationId,
      ...(usage !== undefined ? { usage } : {}),
    });
    return 'booked' as const;
  };
  const said =
    args.streamed === undefined
      ? readUsageReport(op.usageReport)
      : streamUsage(
          args.streamed,
          await readEarlierTurns(sql, { ...args, ...op, conversationId }),
        );
  if (op.mintedKeyId === null || op.kind === MODEL_API_OP_KIND) {
    return book(spentCents, said);
  }
  // Until `settle_after_ms` the op is the retry job's, which knows the log.
  // The sweep leaves it alone, and so does the previous image during a roll:
  // it would read the spend off the deleted key, and book none.
  await sql`
    UPDATE app.sandbox_session_ops SET
      spent_cents = ${spentCents},
      usage_report = coalesce(
        ${jsonParam(sql, said === undefined ? undefined : storedUsageReport(said))},
        usage_report),
      usage_conversation_id = coalesce(
        ${conversationId}, usage_conversation_id),
      settle_after_ms = CASE WHEN ${spentCents}::float8 IS NULL
        THEN settle_after_ms
        ELSE coalesce(settle_after_ms, ${Date.now() + CALL_LOG_GRACE_MS}) END
    WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
      AND spend_settled_at_ms IS NULL
  `;
  const reading = await readGatewayCalls(op.mintedKeyId).catch(
    (error: unknown) => {
      console.warn(
        `[spend-settlement] ${args.sessionId}/${args.execId}: the gateway's call log could not be read:`,
        error instanceof Error ? error.message : error,
      );
      return { status: 'unavailable' } as const;
    },
  );
  if (reading.status === 'unsupported') return book(spentCents, said);
  const age = op.endedAtMs === null ? 0 : Date.now() - op.endedAtMs;
  if (age < CALL_LOG_LAG_MS) return 'pending';
  if (reading.status === 'ok') {
    const usage = await gatewayUsage(sql, op.organizationId, reading.calls);
    const logged = reading.calls.reduce((sum, call) => sum + call.costCents, 0);
    const complete =
      spentCents === null ||
      logged >= spentCents - 1e-6 * Math.max(1, spentCents);
    if (reading.calls.length > 0 && (complete || age >= CALL_LOG_GRACE_MS)) {
      return book(Math.max(spentCents ?? 0, costOf(usage)), usage);
    }
    // A gateway that lost its log with its keys: there is nothing to wait for.
    if (spentCents === null) return book(null, said);
    // No call, and nothing spent. Where the harness says otherwise, a call of
    // a model that costs nothing may still be on its way to the log.
    if (complete && (said === undefined || age >= CALL_LOG_GRACE_MS)) {
      return book(spentCents, { models: [] });
    }
  }
  if (age < CALL_LOG_GRACE_MS) return 'pending';
  console.warn(
    `[spend-settlement] ${args.sessionId}/${args.execId}: the gateway's call log never covered the turn; booking the harness's own account of its tokens`,
  );
  return book(spentCents, said);
}

function costOf(usage: UsageReport): number {
  return usage.models.reduce((sum, model) => sum + (model.costCents ?? 0), 0);
}

/** A turn that ran on a subscription or a device's own sign-in: its hold is
 * a single request at no cost, and it minted no key. */
function isCostFree(op: OpenTurn): boolean {
  return (
    op.budgetCents === 0 &&
    op.mintedKeyId === null &&
    op.kind !== AUTOMATION_LLM_OP_KIND
  );
}

/**
 * Book a subscription turn as the request it was, once, with the tokens its
 * harness's own records show, else the ones it reported when the caller has
 * them. Any other op is left alone: a gateway turn books what its key spent,
 * and a start that died before its mint spent nothing.
 */
export async function settleCostFreeTurn(
  sql: Sql,
  args: EndedTurn,
): Promise<void> {
  const op = await readOpenTurn(sql, args);
  if (op === undefined || !isCostFree(op)) return;
  const turn = {
    sessionId: args.sessionId,
    execId: args.execId,
    harness: op.harness,
    conversationId: args.conversationId ?? op.conversationId,
    startedAtMs: op.startedAtMs,
  };
  const streamed = args.streamed ?? {};
  const earlier = await readEarlierTurns(sql, turn);
  const records = earlier.taken
    ? null
    : await readTurnRecords(turn, earlier, streamed);
  const usage = earlier.taken
    ? { models: [] }
    : unmeteredUsage(records?.report, streamed, earlier);
  await settleSessionOpSpend(sql, {
    sessionId: args.sessionId,
    execId: args.execId,
    spentCents: 0,
    conversationId: turn.conversationId,
    ...(usage !== undefined ? { usage } : {}),
    ...(records?.cursor !== undefined ? { usageCursor: records.cursor } : {}),
  });
}

/** Stamp the revoke fact on the token row(s) carrying the key and on the op
 * that minted it. Only ever called once the gateway confirmed the delete
 * (or reported the key unknown). */
export async function markSessionOpKeyRevoked(
  sql: Sql | TransactionSql,
  args: { sessionId: string; keyId: string },
): Promise<void> {
  const now = Date.now();
  await sql`
    UPDATE app.sandbox_session_tokens SET revoked_at_ms = ${now}
    WHERE session_id = ${args.sessionId}
      AND llm_gateway_key_id = ${args.keyId}
      AND revoked_at_ms IS NULL
  `;
  await sql`
    UPDATE app.sandbox_session_ops SET key_revoked_at_ms = ${now}
    WHERE session_id = ${args.sessionId}
      AND minted_key_id = ${args.keyId}
      AND key_revoked_at_ms IS NULL
  `;
}

/** The settlement port over `sql` + the gateway admin client — the reading
 * qualified by the op's own facts when it has any ({@link
 * adjustSpendReading}). */
export function pgGatewayKeySettlementPort(
  sql: Sql,
  args: {
    sessionId: string;
    execId: string;
    keyId: string;
    hints?: SpendHints;
  },
): TurnKeySettlementPort {
  const hints = args.hints;
  return {
    readSpend: async () => {
      // A figure an earlier attempt read and kept is all there is of it once
      // the key is deleted: the booking only waits for the gateway's log.
      const [kept] = await sql<{ cents: number }[]>`
        SELECT spent_cents::float8 AS "cents" FROM app.sandbox_session_ops
        WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
          AND spent_cents IS NOT NULL AND key_revoked_at_ms IS NOT NULL
        LIMIT 1
      `;
      if (kept !== undefined) return { status: 'ok', cents: kept.cents };
      const reading = await readVirtualKeySpend(args.keyId);
      return hints === undefined ? reading : adjustSpendReading(reading, hints);
    },
    recordSpend: (cents) =>
      recordTurnSpend(sql, {
        sessionId: args.sessionId,
        execId: args.execId,
        spentCents: cents,
      }),
    revokeKey: () => revokeVirtualKey(args.keyId),
    markKeyRevoked: () =>
      markSessionOpKeyRevoked(sql, {
        sessionId: args.sessionId,
        keyId: args.keyId,
      }),
  };
}

/**
 * Finish one op's settlement from wherever it stopped. An op that never
 * minted a key has no spend to read: a subscription turn — its hold a single
 * request at no cost — is booked as that request, with whatever tokens its
 * row carries, and a gateway start that died before its mint is closed with
 * no booking; either way its reservation frees.
 */
export async function reconcileSessionOpKey(
  sql: Sql,
  args: { organizationId: string; sessionId: string; execId: string },
): Promise<GatewayKeySettlementOutcome | null> {
  const op = await readSessionOpSettlement(sql, args);
  if (op === null || op.organizationId !== args.organizationId) return null;
  if (op.kind === AUTOMATION_LLM_OP_KIND) {
    if (op.spendSettled) return { spendSettled: true, keyRevoked: true };
    const known = op.hints.expectedCents !== null;
    const deadline =
      op.hints.settleAfterMs ?? op.startedAtMs + AUTOMATION_LLM_LIFETIME_MS;
    if (!known && Date.now() < deadline)
      return { spendSettled: false, keyRevoked: true };
    const cents = known ? op.hints.expectedCents : op.budgetCents;
    if (
      cents === null ||
      !Number.isFinite(cents) ||
      cents < 0 ||
      (!known &&
        (op.reservedTokens === null ||
          !Number.isSafeInteger(op.reservedTokens) ||
          op.reservedTokens < 0))
    ) {
      throw new Error(
        'The direct LLM reservation has no valid settlement estimate',
      );
    }
    if (!known) {
      // A timeout/crash never proves zero spend. floor_cents marks the
      // reserved estimate; expected_cents remains NULL (not reported usage).
      const estimated = await sql<{ id: string }[]>`
        UPDATE app.sandbox_session_ops SET
          status = 'failed', finalized_at_ms = coalesce(finalized_at_ms, ${Date.now()}),
          finished_at_ms = coalesce(finished_at_ms, ${Date.now()}), floor_cents = budget_cents
        WHERE org_id = ${args.organizationId} AND session_id = ${args.sessionId}
          AND exec_id = ${args.execId} AND kind = ${AUTOMATION_LLM_OP_KIND}
          AND expected_cents IS NULL AND spend_settled_at_ms IS NULL
        RETURNING id
      `;
      // A reported completion or another settlement won the row lock.
      // Re-read its durable fact instead of replacing it with this estimate.
      if (!estimated[0]) return reconcileSessionOpKey(sql, args);
    }
    await settleSessionOpSpend(sql, {
      sessionId: args.sessionId,
      execId: args.execId,
      spentCents: cents,
      ...(!known
        ? {
            usage: {
              models: [
                { inputTokens: op.reservedTokens ?? 0, outputTokens: 0 },
              ],
              estimated: true,
            },
          }
        : {}),
    });
    return { spendSettled: true, keyRevoked: true };
  }
  if (
    op.hints.settleAfterMs !== null &&
    Date.now() < op.hints.settleAfterMs &&
    op.mintedKeyId !== null &&
    // Once the figure is read, only its booking waits — for the gateway's log.
    op.spentCents === null
  ) {
    // Too early to read: the key stays, and a later attempt settles it.
    return { spendSettled: op.spendSettled, keyRevoked: op.keyRevoked };
  }
  if (op.mintedKeyId === null) {
    if (!op.spendSettled && op.budgetCents === 0) {
      await settleCostFreeTurn(sql, {
        sessionId: args.sessionId,
        execId: args.execId,
      });
    } else if (!op.spendSettled) {
      await sql`
        UPDATE app.sandbox_session_ops SET spend_settled_at_ms = ${Date.now()}
        WHERE session_id = ${args.sessionId} AND exec_id = ${args.execId}
          AND spend_settled_at_ms IS NULL
      `;
    }
    return { spendSettled: true, keyRevoked: true };
  }
  const keyId = op.mintedKeyId;
  return settleTurnKey(
    { spendSettled: op.spendSettled, keyRevoked: op.keyRevoked },
    pgGatewayKeySettlementPort(sql, {
      sessionId: args.sessionId,
      execId: args.execId,
      keyId,
      hints: op.hints,
    }),
    (message, error) =>
      console.warn(
        `[spend-settlement] ${args.sessionId}/${args.execId} key ${keyId}: ${message}`,
        ...(error !== undefined ? [error] : []),
      ),
  );
}

export interface ReconcileSweepResult {
  scanned: number;
  settled: number;
  pending: number;
}

/**
 * The sandbox watchdog's pass over finalized ops whose settlement is still
 * open past the grace: the backstop behind the host's own attempt and its
 * scheduled retries (a backend restart between them, a gateway down for
 * longer than the retry ladder). Oldest first, bounded, best-effort per op.
 */
export async function reconcilePendingSessionOpKeys(
  sql: Sql,
  options: { batch: number; now: number; minAgeMs?: number },
): Promise<ReconcileSweepResult> {
  const cutoff =
    options.now - (options.minAgeMs ?? GATEWAY_KEY_RECONCILE_MIN_AGE_MS);
  const candidates = await sql<
    { organizationId: string; sessionId: string; execId: string }[]
  >`
    SELECT org_id AS "organizationId", session_id AS "sessionId",
           exec_id AS "execId"
    FROM app.sandbox_session_ops
    WHERE ((finalized_at_ms IS NOT NULL AND finalized_at_ms < ${cutoff})
        -- A teardown read its key's figure and deleted it, and the turn's
        -- own settle never came: nothing more can be spent.
        OR (key_revoked_at_ms < ${cutoff} AND spent_cents IS NOT NULL)
        OR (kind = ${AUTOMATION_LLM_OP_KIND} AND finalized_at_ms IS NULL
          AND started_at_ms <= ${options.now - AUTOMATION_LLM_LIFETIME_MS}))
      AND (spend_settled_at_ms IS NULL
        OR (minted_key_id IS NOT NULL AND key_revoked_at_ms IS NULL))
      AND (settle_after_ms IS NULL OR settle_after_ms <= ${options.now})
    ORDER BY finalized_at_ms ASC
    LIMIT ${options.batch}
  `;
  const result: ReconcileSweepResult = { scanned: 0, settled: 0, pending: 0 };
  for (const candidate of candidates) {
    result.scanned += 1;
    try {
      const outcome = await reconcileSessionOpKey(sql, candidate);
      if (outcome === null || !settlementPending(outcome)) result.settled += 1;
      else result.pending += 1;
    } catch (error) {
      result.pending += 1;
      console.error(
        `[spend-settlement] sweep could not settle ${candidate.sessionId}/${candidate.execId}:`,
        error,
      );
    }
  }
  return result;
}

/** The scheduled-ref name the hosts use for the settlement retry. */
const GATEWAY_KEY_RECONCILE_REF =
  'sandbox/gateway_reconcile:reconcileSessionOpKey';

/**
 * The ctx-shim scheduler mapping for the settlement retry, shared by the
 * task-agent and automation schedulers: true when `functionName` was the
 * reconcile ref and the job is enqueued, false for anything else.
 */
export async function scheduleGatewayKeyReconcile(
  sql: Sql,
  functionName: string,
  delayMs: number,
  args: unknown,
): Promise<boolean> {
  if (functionName !== GATEWAY_KEY_RECONCILE_REF) return false;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settle builds exactly the reconcile keys its handler re-validates
  const payload = args as {
    organizationId: string;
    sessionId: string;
    execId: string;
  };
  await addJobInTx(
    sql,
    'sandbox.gateway_key_reconcile',
    {
      organizationId: payload.organizationId,
      sessionId: payload.sessionId,
      execId: payload.execId,
    },
    delayMs > 0 ? { startAfter: new Date(Date.now() + delayMs) } : {},
  );
  return true;
}
