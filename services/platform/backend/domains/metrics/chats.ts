import { daysOf, previousRange } from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import {
  ARENA_VERDICTS,
  type ArenaVerdict,
} from '../../../lib/shared/arena.ts';
import {
  classifyChatErrorCode,
  decodeChatError,
  type ChatErrorCode,
} from '../../../lib/shared/chat-errors.ts';
import type {
  ChatComparisons,
  ChatFigures,
  ChatMatchup,
  ChatMetrics,
  ChatModelRow,
  GuardrailMetrics,
} from '../../../lib/shared/chat-metrics.ts';
import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
import {
  agentNames,
  chatAssistant,
  DAY_MS,
  dayOfEpoch,
  facetValues,
  peopleOf,
  scanWindow,
  type MetricsQuery,
} from './scope.ts';

const RECENT_ERRORS = 20;

/** Replies or ratings, added up by the database over one of three things. */
interface Aggregate extends Partial<ChatFigures> {
  section: 'day' | 'agent' | 'model';
  current: boolean;
  day: number | null;
  agent: string | null;
  provider: string | null;
  model: string | null;
}

function noFigures(): ChatFigures {
  return { replies: 0, failed: 0, blocked: 0, helpful: 0, notHelpful: 0 };
}

function add(to: ChatFigures, from: Partial<ChatFigures>): void {
  to.replies += from.replies ?? 0;
  to.failed += from.failed ?? 0;
  to.blocked += from.blocked ?? 0;
  to.helpful += from.helpful ?? 0;
  to.notHelpful += from.notHelpful ?? 0;
}

/** The most replies first, then the most ratings, then by name: the order
 * never moves between two reads. */
function ranked<Row extends ChatFigures>(
  rows: Iterable<Row>,
  nameOf: (row: Row) => string,
): Row[] {
  return [...rows].toSorted(
    (a, b) =>
      b.replies - a.replies ||
      b.helpful + b.notHelpful - (a.helpful + a.notHelpful) ||
      nameOf(a).localeCompare(nameOf(b)),
  );
}

/**
 * One row per model. A reply stores its provider only when the lane that wrote
 * it knew one (a cancelled or failed reply, or an older row, carries the model
 * alone), which used to list a model twice — once under its provider and once
 * under none. Figures without a provider join the model's row when exactly one
 * provider is known for it; with none or several they stay on their own,
 * because guessing would credit the wrong one.
 */
export function foldModels(
  entries: readonly (Partial<ChatFigures> & {
    provider: string | null;
    model: string;
  })[],
): ChatModelRow[] {
  const rows = new Map<string, ChatModelRow>();
  const put = (
    provider: string,
    model: string,
    figures: Partial<ChatFigures>,
  ) => {
    const key = `${provider}\n${model}`;
    const row = rows.get(key) ?? { provider, model, ...noFigures() };
    add(row, figures);
    rows.set(key, row);
  };
  for (const { provider, model, ...figures } of entries) {
    if (provider !== null && provider !== '') put(provider, model, figures);
  }
  const known = [...rows.values()];
  for (const { provider, model, ...figures } of entries) {
    if (provider !== null && provider !== '') continue;
    const servedBy = known.filter((row) => row.model === model);
    put(
      servedBy.length === 1 ? (servedBy[0]?.provider ?? '') : '',
      model,
      figures,
    );
  }
  return ranked(rows.values(), (row) => `${row.model}\n${row.provider}`);
}

/**
 * What people said of two models side by side. Which one was shown as A is
 * theirs to pick, so a pair is kept in alphabetical order and a win counts for
 * the model, never for its side. Two copies of one model compare nothing: they
 * are counted apart, and the rest adds up to the matchups.
 */
export function foldComparisons(
  verdicts: readonly {
    verdict: string;
    modelA: string | null;
    modelB: string | null;
    count: number;
  }[],
): ChatComparisons {
  const matchups = new Map<string, ChatMatchup>();
  let sameModel = 0;
  for (const { modelA, modelB, count, ...row } of verdicts) {
    const verdict = ARENA_VERDICTS.find(
      (known): known is ArenaVerdict => known === row.verdict,
    );
    if (verdict === undefined || modelA === null || modelB === null) continue;
    if (modelA === modelB) {
      sameModel += count;
      continue;
    }
    const swapped = modelA > modelB;
    const [modelLeft, modelRight] = swapped
      ? [modelB, modelA]
      : [modelA, modelB];
    const key = `${modelLeft}\n${modelRight}`;
    const matchup = matchups.get(key) ?? {
      modelLeft,
      modelRight,
      leftWins: 0,
      rightWins: 0,
      ties: 0,
      bothBad: 0,
      total: 0,
    };
    matchup.total += count;
    if (verdict === 'tie') matchup.ties += count;
    else if (verdict === 'both_bad') matchup.bothBad += count;
    else if ((verdict === 'a_better') !== swapped) matchup.leftWins += count;
    else matchup.rightWins += count;
    matchups.set(key, matchup);
  }
  const rows = [...matchups.values()].toSorted(
    (a, b) =>
      b.total - a.total ||
      `${a.modelLeft}\n${a.modelRight}`.localeCompare(
        `${b.modelLeft}\n${b.modelRight}`,
      ),
  );
  const sum = (count: (row: ChatMatchup) => number) =>
    rows.reduce((total, row) => total + count(row), 0);
  return {
    total: sum((row) => row.total),
    decisive: sum((row) => row.leftWins + row.rightWins),
    ties: sum((row) => row.ties),
    bothBad: sum((row) => row.bothBad),
    sameModel,
    matchups: rows,
  };
}

function errorCodeOf(stored: string): ChatErrorCode {
  const decoded = decodeChatError(stored);
  return decoded.code ?? classifyChatErrorCode(decoded.raw ?? stored);
}

/** The chats a filter leaves, as conditions on their thread (`tm`). */
function chatFilter(
  sql: Sql,
  filter: MetricsFilter,
  people: string[] | null,
  agent: ReturnType<typeof chatAssistant>,
) {
  const projects = facetValues(filter, 'project');
  const agents = facetValues(filter, 'agent');
  return sql`
    (${people}::text[] IS NULL OR tm.user_id = ANY(${people}::text[]))
    AND (${projects}::text[] IS NULL OR tm.project_id = ANY(${projects}::text[]))
    AND (${agents}::text[] IS NULL OR ${agent} = ANY(${agents}::text[]))
  `;
}

/**
 * The chats page's read: every reply and rating of the range and of the days
 * before it, added up in the database.
 *
 * A reply is an assistant's message in a chat, once it has ended: a task's
 * discussion is no chat, and one still being written is no reply yet. A chat
 * that somebody forked, edited or compared starts as a copy of the
 * conversation, stamped with the moment of the copy; those copies are left
 * out, or every fork would count its history again.
 */
export async function readChatMetrics(
  sql: Sql,
  organizationId: string,
  { range, filter = {} }: MetricsQuery,
): Promise<ChatMetrics> {
  const { scanStart, start, end } = scanWindow(range);
  const people = await peopleOf(sql, organizationId, filter);
  const providers = facetValues(filter, 'provider');
  const models = facetValues(filter, 'model');
  const answeredBy = chatAssistant(sql);
  const ratedAssistant = chatAssistant(sql, sql`f.agent_slug`);
  const replies = sql`
    reply AS (
      SELECT m.created_at_ms >= ${start} AS "current",
             (m.created_at_ms / ${DAY_MS}::bigint)::int AS day,
             m.created_at_ms AS at,
             ${answeredBy} AS agent,
             nullif(m.provider_slug, '') AS provider, m.model, m.error,
             m.blocked_reason IS NOT NULL AS blocked
      FROM app.messages m
      JOIN app.thread_metadata tm
        ON tm.thread_id = m.thread_id AND tm.org_id = m.org_id
      WHERE m.org_id = ${organizationId} AND m.role = 'assistant'
        AND m.created_at_ms >= ${scanStart} AND m.created_at_ms < ${end}
        AND m.status <> 'pending'
        AND NOT (m.created_at_ms = tm.created_at_ms AND coalesce(
          tm.branch_root_id, tm.branched_from_message_id) IS NOT NULL)
        AND (${providers}::text[] IS NULL
          OR m.provider_slug = ANY(${providers}::text[]))
        AND (${models}::text[] IS NULL OR m.model = ANY(${models}::text[]))
        AND ${chatFilter(sql, filter, people, answeredBy)}
    )
  `;
  const ratings = sql`
    rating AS (
      SELECT f.created_at_ms >= ${start} AS "current",
             (f.created_at_ms / ${DAY_MS}::bigint)::int AS day,
             ${ratedAssistant} AS agent,
             nullif(f.provider, '') AS provider, f.model,
             f.rating = 'positive' AS helpful,
             f.metadata ->> 'arenaVerdict' AS verdict,
             f.metadata ->> 'modelA' AS model_a,
             f.metadata ->> 'modelB' AS model_b
      FROM app.message_feedback f
      LEFT JOIN app.thread_metadata tm
        ON tm.thread_id = f.thread_id AND tm.org_id = f.org_id
      WHERE f.org_id = ${organizationId}
        AND f.lifecycle_status IS DISTINCT FROM 'trashed'
        AND f.created_at_ms >= ${scanStart} AND f.created_at_ms < ${end}
        AND (${providers}::text[] IS NULL
          OR f.provider = ANY(${providers}::text[]))
        AND (${models}::text[] IS NULL OR f.model = ANY(${models}::text[])
          OR f.metadata ->> 'modelA' = ANY(${models}::text[])
          OR f.metadata ->> 'modelB' = ANY(${models}::text[]))
        AND ${chatFilter(sql, filter, people, ratedAssistant)}
    )
  `;
  const sections = sql`
    CASE WHEN GROUPING(day) = 0 THEN 'day'
         WHEN GROUPING(agent) = 0 THEN 'agent' ELSE 'model' END AS section,
    "current", day, agent, provider, model
  `;
  const groups = sql`GROUPING SETS (
    ("current", day), ("current", agent), ("current", provider, model))`;

  const [
    replyRows,
    ratingRows,
    verdicts,
    errors,
    newestErrors,
    guardrails,
    any,
  ] = await Promise.all([
    sql<Aggregate[]>`
      WITH ${replies}
      SELECT ${sections}, count(*)::int AS replies,
             count(*) FILTER (WHERE error IS NOT NULL)::int AS failed,
             count(*) FILTER (WHERE blocked)::int AS blocked
      FROM reply GROUP BY ${groups}
    `,
    sql<Aggregate[]>`
      WITH ${ratings}
      SELECT ${sections}, count(*) FILTER (WHERE helpful)::int AS helpful,
             count(*) FILTER (WHERE NOT helpful)::int AS "notHelpful"
      FROM rating WHERE verdict IS NULL GROUP BY ${groups}
    `,
    sql<
      {
        verdict: string;
        modelA: string | null;
        modelB: string | null;
        count: number;
      }[]
    >`
      WITH ${ratings}
      SELECT verdict, model_a AS "modelA", model_b AS "modelB",
             count(*)::int AS count
      FROM rating WHERE verdict IS NOT NULL AND "current"
      GROUP BY verdict, model_a, model_b
    `,
    // The stored error starts with a line that names its code; an older one is
    // the provider's own words, which no two failures need share.
    sql<{ error: string; count: number }[]>`
      WITH ${replies}
      SELECT CASE WHEN strpos(split_part(error, chr(10), 1), '%22code%22') > 0
               THEN split_part(error, chr(10), 1) ELSE left(error, 1000)
             END AS error, count(*)::int AS count
      FROM reply WHERE "current" AND error IS NOT NULL GROUP BY 1
    `,
    sql<
      {
        at: number;
        error: string;
        provider: string | null;
        model: string | null;
        agent: string | null;
      }[]
    >`
      WITH ${replies}
      SELECT at::float8 AS at, left(error, 1000) AS error, provider, model,
             agent
      FROM reply WHERE "current" AND error IS NOT NULL
      ORDER BY at DESC LIMIT ${RECENT_ERRORS}
    `,
    providers === null && models === null
      ? readGuardrails(sql, organizationId, { range, filter }, people)
      : null,
    sql<{ found: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM app.messages
        WHERE org_id = ${organizationId} AND role = 'assistant'
      ) AS found
    `,
  ]);

  const summary = noFigures();
  const previous = noFigures();
  const days = new Map(
    daysOf(range).map((day) => [day, { day, ...noFigures() }]),
  );
  const assistants = new Map<string | null, ChatFigures>();
  const modelRows: Parameters<typeof foldModels>[0][number][] = [];
  for (const row of [...replyRows, ...ratingRows]) {
    if (row.section === 'day') {
      add(row.current ? summary : previous, row);
      const point = days.get(dayOfEpoch(row.day ?? 0));
      if (row.current && point !== undefined) add(point, row);
    } else if (!row.current) {
      continue;
    } else if (row.section === 'agent') {
      const figures = assistants.get(row.agent) ?? noFigures();
      add(figures, row);
      assistants.set(row.agent, figures);
    } else if (row.model !== null) {
      modelRows.push({
        provider: row.provider,
        model: row.model,
        replies: row.replies ?? 0,
        failed: row.failed ?? 0,
        blocked: row.blocked ?? 0,
        helpful: row.helpful ?? 0,
        notHelpful: row.notHelpful ?? 0,
      });
    }
  }

  const codes = new Map<ChatErrorCode, number>();
  for (const { error, count } of errors) {
    const code = errorCodeOf(error);
    codes.set(code, (codes.get(code) ?? 0) + count);
  }
  const names = await agentNames(sql, organizationId, [
    ...assistants.keys(),
    ...newestErrors.map((row) => row.agent),
  ]);
  const named = (agent: string | null) => {
    const displayName = names.get(agent ?? '');
    return displayName === undefined ? { agent } : { agent, displayName };
  };
  return {
    range,
    previousRange: previousRange(range),
    hasAnyReply: any[0]?.found ?? false,
    summary,
    previous,
    series: [...days.values()],
    assistants: ranked(
      [...assistants].map(([agent, figures]) =>
        Object.assign(named(agent), figures),
      ),
      (row) => row.agent ?? '',
    ),
    models: foldModels(modelRows),
    errors: [...codes]
      .map(([code, count]) => ({ code, count }))
      .toSorted((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    recentErrors: newestErrors.map(({ error, agent, ...row }) =>
      Object.assign(named(agent), row, { code: errorCodeOf(error) }),
    ),
    comparisons: foldComparisons(verdicts),
    guardrails,
  };
}

/** What the guardrails saw in the chats of the range. */
async function readGuardrails(
  sql: Sql,
  organizationId: string,
  { range, filter }: Required<MetricsQuery>,
  people: string[] | null,
): Promise<GuardrailMetrics> {
  const { scanStart, start, end } = scanWindow(range);
  const rows = await sql<
    {
      current: boolean;
      day: number;
      kind: string;
      filterName: string;
      count: number;
    }[]
  >`
    SELECT e.created_at_ms >= ${start} AS "current",
           (e.created_at_ms / ${DAY_MS}::bigint)::int AS day, e.kind,
           e.filter_name AS "filterName", count(*)::int AS count
    FROM app.chat_filter_events e
    LEFT JOIN app.thread_metadata tm
      ON tm.thread_id = e.thread_id AND tm.org_id = e.org_id
    WHERE e.org_id = ${organizationId}
      AND e.created_at_ms >= ${scanStart} AND e.created_at_ms < ${end}
      AND ${chatFilter(sql, filter, people, chatAssistant(sql, sql`e.agent_slug`))}
    GROUP BY 1, 2, 3, 4
  `;
  const events = new Map<string, GuardrailMetrics['events'][number]>();
  const days = new Map(
    daysOf(range).map((day) => [
      day,
      { day, detected: 0, blocked: 0, errors: 0 },
    ]),
  );
  let total = 0;
  let previousTotal = 0;
  let blocked = 0;
  for (const { current, day, kind, filterName, count } of rows) {
    if (!current) {
      previousTotal += count;
      continue;
    }
    total += count;
    if (kind === 'blocked') blocked += count;
    const key = `${filterName}\n${kind}`;
    const event = events.get(key) ?? { filter: filterName, kind, count: 0 };
    event.count += count;
    events.set(key, event);
    const point = days.get(dayOfEpoch(day));
    if (point === undefined) continue;
    if (kind === 'detected') point.detected += count;
    else if (kind === 'blocked') point.blocked += count;
    else point.errors += count;
  }
  return {
    total,
    previousTotal,
    blocked,
    events: [...events.values()].toSorted(
      (a, b) =>
        b.count - a.count ||
        `${a.filter}\n${a.kind}`.localeCompare(`${b.filter}\n${b.kind}`),
    ),
    series: [...days.values()],
  };
}
