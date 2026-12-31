import type { PendingQuery, Row, Sql } from 'postgres';

import {
  AUTOMATION_SUBJECT_ID,
  CHAT_ASSISTANT_SLUG,
  DIRECT_API_AGENT_SLUG,
  EMBEDDING_SLUG,
  IMPROVE_AGENT_SLUG,
  TITLE_AGENT_SLUG,
  TRANSCRIPTION_SLUG,
  TTS_SLUG,
} from '../../../lib/shared/constants/usage.ts';
import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
import type { UsageFigures } from '../../../lib/shared/usage-metrics.ts';

/**
 * The ledger's daily rows as every reader of the usage sees them — the page,
 * the report and the API: two CTEs, `members` and `ledger`, to put behind a
 * `WITH`. One place says what an older row counts as and what a filter keeps,
 * so no two of them can disagree about the same usage.
 *
 * A row keeps its sets of teams and projects. A reader that adds rows up
 * counts each once; one that shows teams or projects takes the sets apart.
 */
export function usageLedgerRows(
  sql: Sql,
  organizationId: string,
  args: { from: string; to: string; filter: MetricsFilter },
): PendingQuery<Row[]> {
  const { filter } = args;
  const values = (facet: keyof MetricsFilter): string[] | null => {
    const wanted = filter[facet];
    return wanted === undefined || wanted.length === 0 ? null : [...wanted];
  };
  return sql`
    members AS (
      SELECT member.user_id, array_agg(DISTINCT member.team_id) AS team_ids
      FROM (
        SELECT tm."userId" AS user_id, tm."teamId" AS team_id
        FROM "teamMember" tm JOIN "team" t ON t."id" = tm."teamId"
        WHERE t."organizationId" = ${organizationId}
        UNION ALL
        SELECT o.principal_user_id, o.team_id FROM app.api_key_owners o
        WHERE o.org_id = ${organizationId} AND o.owner_kind = 'team'
          AND o.team_id IS NOT NULL
      ) member
      GROUP BY member.user_id
    ), booked AS (
      SELECT entry.*,
             -- Runs once booked the door they were started through.
             CASE WHEN entry.user_id LIKE 'trigger:%' THEN ${AUTOMATION_SUBJECT_ID}
               ELSE regexp_replace(entry.user_id, '^(user|api-key):', '')
             END AS person_id,
             -- What a row from before the ledger recorded its source says
             -- all the same: the lanes that book under a name of their own.
             coalesce(entry.source, CASE entry.agent_slug
               WHEN ${TTS_SLUG} THEN 'voice'
               WHEN ${TRANSCRIPTION_SLUG} THEN 'voice'
               WHEN ${EMBEDDING_SLUG} THEN 'knowledge'
               WHEN ${DIRECT_API_AGENT_SLUG} THEN 'api'
               WHEN ${CHAT_ASSISTANT_SLUG} THEN 'chat'
               WHEN ${TITLE_AGENT_SLUG} THEN 'chat'
               WHEN ${IMPROVE_AGENT_SLUG} THEN 'inbox'
             END) AS asked_by
      FROM app.usage_ledger AS entry
      WHERE entry.org_id = ${organizationId}
        AND entry.granularity = 'daily'
        AND entry.period_key >= ${args.from}
        AND entry.period_key <= ${args.to}
    ), ledger AS (
      SELECT booked.period_key AS day,
             booked.user_id, booked.person_id, booked.agent_slug,
             booked.model, booked.provider,
             booked.asked_by AS source, booked.runtime, booked.billing,
             coalesce(booked.team_ids, members.team_ids, '{}') AS team_ids,
             -- Unknown stays unknown: an older row is no row outside projects.
             booked.project_ids,
             booked.connector_name IS NOT NULL AS connector,
             coalesce(booked.audio_duration_sec > 0, false) AS audio,
             coalesce(booked.character_count > 0, false) AS speech,
             booked.billing IS NULL AND booked.total_tokens > 0 AS older,
             coalesce(booked.billing = 'subscription', false) AS subscription,
             -- A connector call is counted as one, never as a model request:
             -- rows booked before that rule carry a request.
             CASE WHEN booked.connector_name IS NULL
               THEN booked.request_count ELSE 0 END AS requests,
             booked.input_tokens, booked.cached_input_tokens,
             booked.cache_write_tokens, booked.output_tokens,
             booked.reasoning_tokens, booked.total_tokens,
             booked.estimated_tokens, booked.character_count,
             booked.cost_estimate_cents AS cost_cents,
             CASE WHEN booked.billing IS NULL THEN booked.cost_estimate_cents
               ELSE booked.list_cost_cents END AS list_cost_cents,
             CASE WHEN booked.billing IS NOT NULL THEN booked.unpriced_tokens
               WHEN booked.cost_estimate_cents = 0 THEN booked.total_tokens
               ELSE 0 END AS unpriced_tokens
      FROM booked
      LEFT JOIN members ON booked.team_ids IS NULL
        AND members.user_id = booked.person_id
      WHERE (${values('team')}::text[] IS NULL OR ${values('team')}::text[]
          && coalesce(booked.team_ids, members.team_ids))
        AND (${values('project')}::text[] IS NULL
          OR ${values('project')}::text[] && booked.project_ids)
        AND (${values('person')}::text[] IS NULL
          OR booked.person_id = ANY(${values('person')}::text[]))
        AND (${values('source')}::text[] IS NULL
          OR booked.asked_by = ANY(${values('source')}::text[]))
        AND (${values('runtime')}::text[] IS NULL
          OR booked.runtime = ANY(${values('runtime')}::text[]))
        AND (${values('provider')}::text[] IS NULL
          OR booked.provider = ANY(${values('provider')}::text[]))
        AND (${values('model')}::text[] IS NULL
          OR booked.model = ANY(${values('model')}::text[]))
        AND (${values('agent')}::text[] IS NULL
          OR booked.agent_slug = ANY(${values('agent')}::text[]))
        AND (${values('billing')}::text[] IS NULL
          OR booked.billing = ANY(${values('billing')}::text[]))
    )
  `;
}

/** What the usage can be broken down by, one row per combination. */
export const USAGE_DIMENSIONS = [
  'day',
  'week',
  'month',
  'team',
  'project',
  'person',
  'source',
  'runtime',
  'provider',
  'model',
  'agent',
  'billing',
] as const;

export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

/** What a row or a total of the usage says beside its figures. */
export interface UsageMeasures extends UsageFigures {
  /** The part of the tokens OpenRouter has no price for. */
  unpricedTokens: number;
  /** The part Tale counted itself. */
  estimatedTokens: number;
}

export type UsageRow = UsageMeasures & {
  /** One value per dimension asked for, in its order; `null` for none. */
  keys: (string | null)[];
};

/** The columns a dimension is read from, as text that sorts. */
function dimension(sql: Sql, name: UsageDimension): PendingQuery<Row[]> {
  const columns: Record<UsageDimension, () => PendingQuery<Row[]>> = {
    day: () => sql`day`,
    week: () => sql`to_char(date_trunc('week', day::date), 'YYYY-MM-DD')`,
    month: () => sql`substring(day, 1, 7)`,
    team: () => sql`team.id`,
    project: () => sql`project.id`,
    person: () => sql`person_id`,
    source: () => sql`source`,
    runtime: () => sql`runtime`,
    provider: () => sql`provider`,
    model: () => sql`model`,
    agent: () => sql`agent_slug`,
    billing: () => sql`billing`,
  };
  return columns[name]();
}

/** A sum of cents and their fractions, without the noise adding up floating
 * point leaves behind the digits that mean something. */
export function centsOf(
  sql: Sql,
  sum: PendingQuery<Row[]>,
): PendingQuery<Row[]> {
  return sql`round(coalesce(${sum}, 0)::numeric, 6)::float8`;
}

function measures(sql: Sql): PendingQuery<Row[]> {
  return sql`
    coalesce(sum(requests), 0)::float8 AS "requests",
    coalesce(sum(input_tokens), 0)::float8 AS "inputTokens",
    coalesce(sum(cached_input_tokens), 0)::float8 AS "cachedInputTokens",
    coalesce(sum(cache_write_tokens), 0)::float8 AS "cacheWriteTokens",
    coalesce(sum(output_tokens), 0)::float8 AS "outputTokens",
    coalesce(sum(reasoning_tokens), 0)::float8 AS "reasoningTokens",
    coalesce(sum(total_tokens), 0)::float8 AS "tokens",
    ${centsOf(sql, sql`sum(cost_cents)`)} AS "costCents",
    ${centsOf(sql, sql`sum(list_cost_cents)`)} AS "listCostCents",
    coalesce(sum(unpriced_tokens), 0)::float8 AS "unpricedTokens",
    coalesce(sum(estimated_tokens), 0)::float8 AS "estimatedTokens"
  `;
}

/**
 * The usage as plain rows, one per combination of the dimensions asked for,
 * in their order. A call counts in each team its person was in and in each
 * project it belonged to, so rows by team or project can add up to more than
 * the total; the total never does. A connector's calls are no usage.
 */
export async function readUsageRows(
  sql: Sql,
  organizationId: string,
  args: {
    from: string;
    to: string;
    filter: MetricsFilter;
    by: readonly UsageDimension[];
    limit: number;
    offset: number;
  },
): Promise<{ rows: UsageRow[]; total: UsageMeasures }> {
  const source = usageLedgerRows(sql, organizationId, args);
  const keys = args.by.map((name) => dimension(sql, name));
  // `keys` as one list of SQL, separated by commas.
  const list = keys.reduce<PendingQuery<Row[]> | null>(
    (before, key) => (before === null ? key : sql`${before}, ${key}`),
    null,
  );
  const [[total], rows] = await Promise.all([
    sql<UsageMeasures[]>`
      WITH ${source} SELECT ${measures(sql)} FROM ledger WHERE NOT connector
    `,
    list === null
      ? []
      : sql<UsageRow[]>`
          WITH ${source}
          SELECT to_jsonb(ARRAY[${list}]::text[]) AS keys, ${measures(sql)}
          FROM ledger
          ${
            args.by.includes('team')
              ? sql`CROSS JOIN LATERAL unnest(
                  CASE WHEN cardinality(team_ids) = 0
                    THEN ARRAY[NULL::text] ELSE team_ids END) AS team(id)`
              : sql``
          }
          ${
            args.by.includes('project')
              ? sql`CROSS JOIN LATERAL unnest(
                  CASE WHEN coalesce(cardinality(project_ids), 0) = 0
                    THEN ARRAY[NULL::text] ELSE project_ids END) AS project(id)`
              : sql``
          }
          WHERE NOT connector
          GROUP BY ${list}
          ORDER BY ${list}
          LIMIT ${args.limit} OFFSET ${args.offset}
        `,
  ]);
  if (total === undefined) throw new Error('an aggregate always answers');
  return { rows: [...rows], total };
}
