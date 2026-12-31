import { randomUUID } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import {
  AUTOMATION_SUBJECT_ID,
  type UsageSource,
} from '../../../lib/shared/constants/usage.ts';
import type {
  CallUsage,
  TokenCounts,
} from '../../../lib/shared/pricing/token-cost.ts';
import { countsOf } from '../../../lib/shared/pricing/usage-report.ts';
import { estimateTurnCostCents } from '../chat/store.ts';
import { reserveTurnBudget } from '../sandbox/turn-budget.ts';
import { loadAttributedBudgetSubject } from './attributed-subject.ts';
import {
  budgetPolicyActive,
  type BudgetViolation,
  findBudgetViolation,
  resolveTurnAllowance,
} from './budget-gate.ts';
import { budgetRefusalMessage } from './budget-refusal.ts';
import { readInFlightReservations } from './budget-reservations.ts';
import { DIRECT_CALL_OP_KIND } from './direct-call-kind.ts';
import { incrementUsageLedger } from './service.ts';

/**
 * A call the platform makes straight to a provider, with no gateway key in
 * between — an automation's `llm` step, a chat title, the Inbox's Improve, a
 * transcription, an embedding request — held against the caps that bind whoever it is for, the way a managed turn
 * holds its allowance:
 *
 *  1. OPEN — before the call, its worst case is measured against every cap
 *     that binds its subject, after the booked spend and every hold in
 *     flight (`reserveTurnBudget`, kind `direct-call`, under the
 *     budget-admission lock), and admitted whole or not at all: a call
 *     whose worst case no longer fits is refused with the cap's own
 *     sentence. The worst case is the call's priced ceiling — a text
 *     model's estimated prompt plus its whole output cap, a transcription's
 *     whole recording at its price per minute. An admitted call
 *     is recorded on an op row (`app.sandbox_session_ops`, `session_id`
 *     `direct-call:<lane>`), stamped with the subject, the lane's label,
 *     the API key and the projects, whose `budget_cents` is the hold every
 *     later admission counts.
 *  2. SETTLE — after the call, what it cost is booked into the usage ledger
 *     under the row's stamp, and the hold released, in one transaction. A
 *     call that spent nothing is closed without a booking.
 *  3. A call whose process died never settles: once its deadline passes,
 *     the sandbox watchdog releases its hold ({@link releaseStaleDirectCalls}),
 *     and a day after the call started the row goes
 *     ({@link sweepSettledDirectCalls}) — the ledger keeps the spend.
 *
 * Settling books once: the booked figure (`spent_cents`) is the gate, not
 * the released hold, so a replayed settle books nothing twice and a call
 * that outlives its deadline is still booked when it does end. In an
 * organization whose budget policy binds nothing, a call is recorded all
 * the same — on a row that holds nothing (`budget_cents` NULL), which no
 * admission counts — so its settle books from the row as well: once, and
 * under the pseudonym if the person was erased while it ran.
 */

/** How long a settled call's row stays: the ledger keeps the spend. */
const SETTLED_ROW_RETENTION_MS = 24 * 60 * 60 * 1000;
const SWEEP_BATCH = 500;
const SWEEP_MAX_BATCHES = 20;

/** What each kind of direct call is made for, as the ledger names it. */
const DIRECT_CALL_SOURCES = {
  title: 'chat',
  improve: 'inbox',
  embedding: 'knowledge',
  transcription: 'voice',
} as const satisfies Record<string, UsageSource>;

/** The lane as the op row names it: `direct-call:<lane>`. */
export type DirectCallLane = keyof typeof DIRECT_CALL_SOURCES;

/** Whose call it is, as the ledger books it. */
export interface DirectCallSubject {
  /** A person, `__automation__` for work nobody started, or the identity of
   * an API key that is not a person. */
  userId: string;
  /** The lane's label in the usage ledger: an automation's name,
   * `thread-title`, `inbox-improve`, `__tts__`, …. */
  agentSlug: string;
  apiKeyId?: string;
  projectIds?: readonly string[];
}

/** One admitted call: its op row, and whose call it is. */
export interface DirectCallLease {
  organizationId: string;
  lane: DirectCallLane;
  sessionId: string;
  execId: string;
  subject: DirectCallSubject;
}

/** Whether a value handed back through an untyped seam is a lease this
 * module issued. */
export function isDirectCallLease(value: unknown): value is DirectCallLease {
  if (typeof value !== 'object' || value === null) return false;
  const subject: unknown = Reflect.get(value, 'subject');
  return (
    typeof Reflect.get(value, 'organizationId') === 'string' &&
    Object.hasOwn(DIRECT_CALL_SOURCES, String(Reflect.get(value, 'lane'))) &&
    typeof Reflect.get(value, 'sessionId') === 'string' &&
    typeof Reflect.get(value, 'execId') === 'string' &&
    typeof subject === 'object' &&
    subject !== null &&
    typeof Reflect.get(subject, 'userId') === 'string' &&
    typeof Reflect.get(subject, 'agentSlug') === 'string'
  );
}

export type DirectCallAdmission =
  | { allowed: true; lease: DirectCallLease }
  | { allowed: false; reason: string; violation?: BudgetViolation };

/** What a call may cost and use at most — the hold it takes. */
export interface DirectCallWorstCase {
  /** At the catalog price; held in whole cents, rounded up. */
  cents: number;
  tokens: number;
}

/** The cents a worst case holds: whole cents, never less than one. */
function holdCents(worstCase: DirectCallWorstCase): number {
  return Math.max(1, Math.ceil(worstCase.cents));
}

/** The tokens a worst case holds. */
function holdTokens(worstCase: DirectCallWorstCase): number {
  return Math.max(0, Math.ceil(worstCase.tokens));
}

export async function openDirectCall(
  sql: Sql,
  args: {
    organizationId: string;
    lane: DirectCallLane;
    subject: DirectCallSubject;
    worstCase: DirectCallWorstCase;
    /** `<providerSlug>/<modelId>`, the op row's record of the model. */
    modelRef?: string;
    /** The longest the call may take; past it, its hold lapses. */
    maxDurationMs: number;
  },
): Promise<DirectCallAdmission> {
  const lease: DirectCallLease = {
    organizationId: args.organizationId,
    lane: args.lane,
    sessionId: `${DIRECT_CALL_OP_KIND}:${args.lane}`,
    execId: randomUUID(),
    subject: args.subject,
  };
  const deadlineAtMs = Date.now() + args.maxDurationMs;
  if (!(await budgetPolicyActive(sql, args.organizationId))) {
    await recordUnheldCall(sql, lease, {
      deadlineAtMs,
      ...(args.modelRef !== undefined ? { modelRef: args.modelRef } : {}),
    });
    return { allowed: true, lease };
  }
  const allowance = await reserveTurnBudget(sql, {
    organizationId: args.organizationId,
    sessionId: lease.sessionId,
    execId: lease.execId,
    kind: DIRECT_CALL_OP_KIND,
    defaultBudgetCents: holdCents(args.worstCase),
    ...(args.modelRef !== undefined ? { modelRef: args.modelRef } : {}),
    subject: {
      userId: args.subject.userId,
      agentSlug: args.subject.agentSlug,
      ...(args.subject.apiKeyId !== undefined
        ? { apiKeyId: args.subject.apiKeyId }
        : {}),
      ...(args.subject.projectIds !== undefined &&
      args.subject.projectIds.length > 0
        ? { projectIds: args.subject.projectIds }
        : {}),
    },
    whole: { prospectiveTokens: holdTokens(args.worstCase) },
    deadlineAtMs,
  });
  if (allowance.allowed) return { allowed: true, lease };
  return {
    allowed: false,
    reason:
      allowance.violation !== undefined
        ? budgetRefusalMessage(allowance.violation)
        : allowance.reason,
    ...(allowance.violation !== undefined
      ? { violation: allowance.violation }
      : {}),
  };
}

/** Record a call that holds nothing — no budget binds its organization —
 * on its op row: no lock, no check, and no `budget_cents`, so no admission
 * counts it; the row is there for the settle to book from. */
async function recordUnheldCall(
  sql: Sql,
  lease: DirectCallLease,
  args: { deadlineAtMs: number; modelRef?: string },
): Promise<void> {
  const now = Date.now();
  const projectIds = lease.subject.projectIds ?? [];
  await sql`
    INSERT INTO app.sandbox_session_ops (
      org_id, session_id, exec_id, kind, status, user_id, agent_slug,
      api_key_id, project_ids, model_ref, deadline_ms, heartbeat_at_ms,
      started_at_ms
    ) VALUES (
      ${lease.organizationId}, ${lease.sessionId}, ${lease.execId},
      ${DIRECT_CALL_OP_KIND}, 'running', ${lease.subject.userId},
      ${lease.subject.agentSlug}, ${lease.subject.apiKeyId ?? null},
      ${projectIds.length > 0 ? [...projectIds] : null},
      ${args.modelRef ?? null}, ${args.deadlineAtMs}, ${now}, ${now}
    )
  `;
}

/** A text model's call, by its connector and catalog id. */
export interface TokenCallModel {
  organizationId: string;
  /** The serving connector's slug and the catalog id it is called with —
   * the pair the catalog prices. */
  provider: string;
  model: string;
}

/**
 * Open a text model's call: its worst case is the prompt plus its whole
 * output cap, at the catalog price (`estimateTurnCostCents`, the price the
 * booking uses too).
 */
export async function openTokenCall(
  sql: Sql,
  args: TokenCallModel & {
    lane: DirectCallLane;
    subject: DirectCallSubject;
    promptTokens: number;
    maxOutputTokens: number;
    maxDurationMs: number;
  },
): Promise<DirectCallAdmission> {
  const cents = await estimateTurnCostCents(sql, {
    organizationId: args.organizationId,
    provider: args.provider,
    model: args.model,
    inputTokens: args.promptTokens,
    outputTokens: args.maxOutputTokens,
  });
  return openDirectCall(sql, {
    organizationId: args.organizationId,
    lane: args.lane,
    subject: args.subject,
    worstCase: {
      cents,
      tokens: args.promptTokens + args.maxOutputTokens,
    },
    modelRef: `${args.provider}/${args.model}`,
    maxDurationMs: args.maxDurationMs,
  });
}

/** Book a text model's call in its hold's place: at what its provider said it
 * charged, else at the catalog price. */
export async function settleTokenCall(
  sql: Sql,
  lease: DirectCallLease,
  usage: TokenCallModel & CallUsage & { estimated?: boolean },
): Promise<'settled' | 'already_settled'> {
  const {
    organizationId: _org,
    provider,
    model,
    chargedUsd: _charged,
    ...tokens
  } = usage;
  return settleDirectCall(sql, lease, {
    provider,
    model,
    ...tokens,
    costCents: await estimateTurnCostCents(sql, usage),
  });
}

/**
 * The early answer before work that would only be refused: whether a
 * limit that binds `subject` is already reached, counting what the work in
 * flight holds. Holds nothing — the calls the work makes hold their own.
 *
 * With `worstCase`, the answer is the one the work's first call will get:
 * whether a hold of that worst case would be admitted whole
 * (`openDirectCall`), so a cap with less than a cent, or fewer tokens than
 * one request, left reads as blocked too — the room every hold needs, which
 * calls costing a fraction of a cent can never use up on their own.
 */
export async function directCallBlocked(
  sql: Sql,
  args: {
    organizationId: string;
    subject: DirectCallSubject;
    worstCase?: DirectCallWorstCase;
  },
): Promise<BudgetViolation | null> {
  if (!(await budgetPolicyActive(sql, args.organizationId))) return null;
  const subject = await loadAttributedBudgetSubject(
    sql,
    args.organizationId,
    args.subject,
  );
  const reservations = await readInFlightReservations(sql, subject);
  if (args.worstCase === undefined) {
    return findBudgetViolation(sql, subject, { reservations });
  }
  const allowance = await resolveTurnAllowance(sql, {
    ...subject,
    defaultCents: holdCents(args.worstCase),
    reservations,
    whole: { prospectiveTokens: holdTokens(args.worstCase) },
  });
  return allowance.allowed ? null : (allowance.violation ?? null);
}

/** What a call cost, as the provider reported it and the catalog priced it. */
export interface DirectCallSpend extends TokenCounts {
  provider: string;
  model: string;
  /** Priced by the caller: the catalog's token price (prompt-cache hits at
   * their own rate), a voice's per-character price, …. */
  costCents: number;
  /** The provider sent no count: the tokens are the platform's own. */
  estimated?: boolean;
  /** Voice output's measure. */
  characterCount?: number;
  /** A transcription's measure. */
  audioDurationSec?: number;
}

/**
 * Book the call's spend under its op row's stamp and release its hold, in
 * one transaction. `'already_settled'` when it was booked before — a replay
 * books nothing twice — or its row is gone (an erasure deleted it).
 */
export async function settleDirectCall(
  sql: Sql,
  lease: DirectCallLease,
  spend: DirectCallSpend,
): Promise<'settled' | 'already_settled'> {
  const now = Date.now();
  return sql.begin(async (tx) => {
    const rows = await tx<
      {
        userId: string | null;
        agentSlug: string | null;
        apiKeyId: string | null;
        projectIds: string[] | null;
      }[]
    >`
      UPDATE app.sandbox_session_ops SET
        status = 'completed',
        spent_cents = ${spend.costCents},
        input_tokens = ${spend.inputTokens},
        output_tokens = ${spend.outputTokens},
        spend_settled_at_ms = coalesce(spend_settled_at_ms, ${now}),
        finalized_at_ms = coalesce(finalized_at_ms, ${now}),
        finished_at_ms = coalesce(finished_at_ms, ${now})
      WHERE org_id = ${lease.organizationId}
        AND session_id = ${lease.sessionId} AND exec_id = ${lease.execId}
        AND kind = ${DIRECT_CALL_OP_KIND} AND spent_cents IS NULL
      RETURNING user_id AS "userId", agent_slug AS "agentSlug",
        api_key_id AS "apiKeyId", project_ids AS "projectIds"
    `;
    const op = rows[0];
    if (op === undefined) return 'already_settled';
    await bookDirectCall(tx, lease, op, spend, now);
    return 'settled';
  });
}

async function bookDirectCall(
  tx: TransactionSql,
  lease: DirectCallLease,
  op: {
    userId: string | null;
    agentSlug: string | null;
    apiKeyId: string | null;
    projectIds: string[] | null;
  },
  spend: DirectCallSpend,
  now: number,
): Promise<void> {
  const { costCents, ...used } = spend;
  await incrementUsageLedger(tx, {
    organizationId: lease.organizationId,
    source: DIRECT_CALL_SOURCES[lease.lane],
    // Every lane names a subject; a row without one is nobody's spend.
    userId: op.userId ?? AUTOMATION_SUBJECT_ID,
    ...(op.apiKeyId !== null ? { apiKeyId: op.apiKeyId } : {}),
    ...(op.agentSlug !== null ? { agentSlug: op.agentSlug } : {}),
    ...(op.projectIds !== null && op.projectIds.length > 0
      ? { projectIds: op.projectIds }
      : {}),
    ...used,
    // One call: its own prompt decides what it costs through OpenRouter.
    calls: [countsOf(used)],
    costEstimateCents: costCents,
    timestamp: now,
  });
}

/** Close the row of a call that spent nothing — refused upstream before
 * any work, or cancelled before it was sent — without a booking. */
export async function releaseDirectCall(
  sql: Sql | TransactionSql,
  lease: DirectCallLease,
): Promise<void> {
  const now = Date.now();
  await sql`
    UPDATE app.sandbox_session_ops SET
      status = 'cancelled',
      spend_settled_at_ms = ${now},
      finalized_at_ms = coalesce(finalized_at_ms, ${now}),
      finished_at_ms = coalesce(finished_at_ms, ${now})
    WHERE org_id = ${lease.organizationId}
      AND session_id = ${lease.sessionId} AND exec_id = ${lease.execId}
      AND kind = ${DIRECT_CALL_OP_KIND} AND spend_settled_at_ms IS NULL
  `;
}

/**
 * The sandbox watchdog's pass over calls whose process died mid-call: a
 * hold past its deadline stops counting. A call that does end after this
 * is still booked when it settles.
 */
export async function releaseStaleDirectCalls(
  sql: Sql,
  now: number = Date.now(),
): Promise<number> {
  // `kind = 'direct-call'` is written as a literal so the planner can match
  // the partial index `sandbox_session_ops_direct_call_open` (0156).
  const released = await sql<{ id: string }[]>`
    UPDATE app.sandbox_session_ops SET
      status = 'failed',
      spend_settled_at_ms = ${now},
      finalized_at_ms = coalesce(finalized_at_ms, ${now}),
      finished_at_ms = coalesce(finished_at_ms, ${now})
    WHERE kind = 'direct-call' AND spend_settled_at_ms IS NULL
      AND deadline_ms < ${now}
    RETURNING id
  `;
  return released.length;
}

/** Delete settled call rows a day after their call started, oldest first
 * and in bounded batches: the row only carried the hold. */
export async function sweepSettledDirectCalls(
  sql: Sql,
  options: { now?: number } = {},
): Promise<number> {
  const cutoff = (options.now ?? Date.now()) - SETTLED_ROW_RETENTION_MS;
  let deleted = 0;
  for (let round = 0; round < SWEEP_MAX_BATCHES; round += 1) {
    // The literal kind matches the partial index
    // `sandbox_session_ops_direct_call_started` (0156).
    const rows = await sql<{ id: string }[]>`
      DELETE FROM app.sandbox_session_ops
      WHERE id IN (
        SELECT id FROM app.sandbox_session_ops
        WHERE kind = 'direct-call'
          AND spend_settled_at_ms IS NOT NULL
          AND started_at_ms < ${cutoff}
        ORDER BY started_at_ms
        LIMIT ${SWEEP_BATCH}
      )
      RETURNING id
    `;
    deleted += rows.length;
    if (rows.length < SWEEP_BATCH) break;
  }
  return deleted;
}
