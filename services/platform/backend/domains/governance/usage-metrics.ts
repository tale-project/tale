import {
  daysOf,
  previousRange,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
import type {
  OrgUsageMetrics,
  ProjectUsage,
  UsageApiKeyIdentity,
  UsageFigures,
  UsagePoint,
} from '../../../lib/shared/usage-metrics.ts';
import {
  foldOrgUsageMetrics,
  sumFigures,
  type UsageAggregate,
} from '../../core/governance/get_org_usage_metrics.ts';
import { centsOf, usageLedgerRows } from './usage-rows.ts';

/** What a read of the usage is about: whole days, and what they are narrowed
 * to. */
export interface UsageQuery {
  range: MetricsRange;
  filter?: MetricsFilter;
}

/**
 * The usage page's read of the ledger. The database adds every row up, once
 * per section of the page, so the figures are whole however much was booked;
 * the fold (`core/governance/get_org_usage_metrics.ts`) names and orders them.
 *
 * Rows booked before the ledger knew teams, projects, cached tokens, sources
 * and OpenRouter's prices (`billing IS NULL`, 0246) count under the teams
 * their person is in today, and at OpenRouter's prices as what they cost —
 * which was the same vendor's price; one that cost nothing has no such figure
 * and counts as unpriced.
 */
export async function getOrgUsageMetricsPg(
  sql: Sql,
  organizationId: string,
  { range, filter = {} }: UsageQuery,
): Promise<OrgUsageMetrics> {
  const [aggregates, projectBuckets] = await Promise.all([
    readAggregates(sql, organizationId, { range, filter }),
    // A project's own buckets reach back as far as the ledger does; the
    // ledger's rows name their projects only since 0246. They know nothing
    // else, so any filter reads the rows.
    Object.keys(filter).length > 0
      ? null
      : readProjectBuckets(sql, organizationId, range),
  ]);
  const older = aggregates.some(
    (row) => row.section === 'series' && row.current && row.older,
  );
  const metrics = await foldOrgUsageMetrics(
    projectBuckets === null
      ? aggregates
      : [
          ...aggregates.filter(
            (row) =>
              row.section !== 'project' ||
              // What was used outside projects is known only when every row
              // of the range says so.
              (row.key === null && !older),
          ),
          ...projectBuckets,
        ],
    range,
    {
      users: async (ids) => {
        const rows = await sql<{ id: string; name: string | null }[]>`
          SELECT "id", "name" FROM "user" WHERE "id" = ANY(${ids})
        `;
        return namesOf(rows);
      },
      // Project agents book under their id (`governance/README.md`); the
      // assistants table shows the agent's name. Slugs that are no project
      // agent (a chat assistant, an automation, a sentinel) stay.
      agents: async (slugs) => {
        const rows = await sql<{ id: string; name: string | null }[]>`
          SELECT id, name FROM app.project_agents
          WHERE org_id = ${organizationId} AND id = ANY(${slugs})
        `;
        return namesOf(rows);
      },
      teams: async (ids) => {
        const rows = await sql<{ id: string; name: string | null }[]>`
          SELECT "id", "name" FROM "team"
          WHERE "organizationId" = ${organizationId} AND "id" = ANY(${ids})
        `;
        return namesOf(rows);
      },
      projects: async (ids) => {
        const rows = await sql<{ id: string; name: string | null }[]>`
          SELECT id, name FROM app.projects
          WHERE org_id = ${organizationId} AND id = ANY(${ids})
        `;
        return namesOf(rows);
      },
      apiKeys: (ids) => readApiKeyIdentities(sql, organizationId, ids),
    },
  );
  if (metrics.olderUsage === undefined) return metrics;
  const [first] = await sql<{ day: string | null }[]>`
    SELECT min(period_key) AS day FROM app.usage_ledger_scoped
    WHERE org_id = ${organizationId} AND granularity = 'daily'
  `;
  return { ...metrics, olderUsage: { detailedSince: first?.day ?? null } };
}

function namesOf(
  rows: readonly { id: string; name: string | null }[],
): Map<string, string> {
  return new Map(
    rows.flatMap(({ id, name }) => (name === null ? [] : [[id, name]])),
  );
}

/**
 * Every section of the page out of one scan of the ledger's daily rows. The
 * filter binds the scan itself, so each section answers for the same usage. A
 * row's team and project sets are taken apart for their own sections alone:
 * the totals count each row once.
 */
async function readAggregates(
  sql: Sql,
  organizationId: string,
  { range, filter }: Required<UsageQuery>,
): Promise<UsageAggregate[]> {
  const rows = await sql<UsageAggregate[]>`
    WITH ${usageLedgerRows(sql, organizationId, {
      from: previousRange(range).from,
      to: range.to,
      filter,
    })}, windowed AS (
      SELECT *, day >= ${range.from} AS "current" FROM ledger
    ), section AS (
      SELECT CASE
               WHEN GROUPING(day) = 0 THEN 'series'
               WHEN GROUPING(user_id) = 0 THEN 'user'
               WHEN GROUPING(agent_slug) = 0 THEN 'agent'
               WHEN GROUPING(source) = 0 THEN 'source'
               ELSE 'model'
             END AS name,
             "current",
             CASE
               WHEN GROUPING(day) = 0 THEN day
               WHEN GROUPING(user_id) = 0 THEN user_id
               WHEN GROUPING(agent_slug) = 0 THEN agent_slug
               WHEN GROUPING(source) = 0 THEN source
               ELSE model
             END AS key,
             provider, runtime, connector, audio, speech,
             bool_or(older) AS older,
             sum(requests) AS requests,
             sum(input_tokens) AS input_tokens,
             sum(cached_input_tokens) AS cached_input_tokens,
             sum(cache_write_tokens) AS cache_write_tokens,
             sum(output_tokens) AS output_tokens,
             sum(reasoning_tokens) AS reasoning_tokens,
             sum(total_tokens) AS total_tokens,
             sum(cost_cents) AS cost_cents,
             sum(list_cost_cents) AS list_cost_cents,
             sum(character_count) AS characters,
             sum(total_tokens) FILTER (WHERE subscription)
               AS subscription_tokens,
             sum(list_cost_cents) FILTER (WHERE subscription)
               AS subscription_list_cost_cents,
             sum(unpriced_tokens) AS unpriced_tokens,
             sum(estimated_tokens) AS estimated_tokens
      FROM windowed
      GROUP BY GROUPING SETS (
        ("current", day, connector, audio, speech),
        ("current", user_id, connector, audio, speech),
        ("current", agent_slug, connector, audio, speech),
        ("current", source, runtime, connector, audio, speech),
        ("current", provider, model, connector, audio, speech)
      )
      UNION ALL
      SELECT split.name, true, split.id, NULL, NULL, false, false, false,
             bool_or(older), sum(requests), sum(input_tokens),
             sum(cached_input_tokens), sum(cache_write_tokens),
             sum(output_tokens), sum(reasoning_tokens), sum(total_tokens),
             sum(cost_cents), sum(list_cost_cents), 0, 0, 0, 0, 0
      FROM windowed
      CROSS JOIN LATERAL (
        SELECT 'team' AS name, team.id FROM unnest(
          CASE WHEN cardinality(team_ids) = 0
            THEN ARRAY[NULL::text] ELSE team_ids END) AS team(id)
        UNION ALL
        SELECT 'project', project.id FROM unnest(
          CASE WHEN cardinality(project_ids) = 0
            THEN ARRAY[NULL::text] ELSE project_ids END) AS project(id)
      ) AS split
      WHERE "current"
      GROUP BY split.name, split.id
    )
    SELECT name AS "section", "current", key, provider, runtime, connector,
           audio, speech, older, requests::float8 AS "requests",
           input_tokens::float8 AS "inputTokens",
           cached_input_tokens::float8 AS "cachedInputTokens",
           cache_write_tokens::float8 AS "cacheWriteTokens",
           output_tokens::float8 AS "outputTokens",
           reasoning_tokens::float8 AS "reasoningTokens",
           total_tokens::float8 AS "tokens",
           ${centsOf(sql, sql`cost_cents`)} AS "costCents",
           ${centsOf(sql, sql`list_cost_cents`)} AS "listCostCents",
           coalesce(characters, 0)::float8 AS "characters",
           coalesce(subscription_tokens, 0)::float8 AS "subscriptionTokens",
           ${centsOf(sql, sql`subscription_list_cost_cents`)}
             AS "subscriptionListCostCents",
           unpriced_tokens::float8 AS "unpricedTokens",
           estimated_tokens::float8 AS "estimatedTokens"
    FROM section
  `;
  return [...rows];
}

/** The figures of a project's own daily buckets, as SQL. One that was filled
 * before 0246 says nothing of OpenRouter's prices: like the ledger's older
 * rows, it counts there as what it cost. */
function projectFigures(sql: Sql) {
  return sql`
    sum(request_count)::float8 AS "requests",
    sum(input_tokens)::float8 AS "inputTokens",
    sum(cached_input_tokens)::float8 AS "cachedInputTokens",
    sum(cache_write_tokens)::float8 AS "cacheWriteTokens",
    sum(output_tokens)::float8 AS "outputTokens",
    sum(reasoning_tokens)::float8 AS "reasoningTokens",
    sum(total_tokens)::float8 AS "tokens",
    ${centsOf(sql, sql`sum(cost_estimate_cents)`)} AS "costCents",
    ${centsOf(
      sql,
      sql`sum(CASE WHEN list_cost_cents = 0 AND unpriced_tokens = 0
        THEN cost_estimate_cents ELSE list_cost_cents END)`,
    )} AS "listCostCents"
  `;
}

/** What each project used in a range, as the usage page's section. */
async function readProjectBuckets(
  sql: Sql,
  organizationId: string,
  range: MetricsRange,
): Promise<UsageAggregate[]> {
  const rows = await readProjectsUsage(sql, organizationId, range);
  return [...rows].map(([key, figures]) =>
    Object.assign(
      {
        section: 'project' as const,
        current: true,
        key,
        provider: null,
        runtime: null,
        connector: false,
        audio: false,
        speech: false,
        older: false,
        characters: 0,
        subscriptionTokens: 0,
        subscriptionListCostCents: 0,
        unpricedTokens: 0,
        estimatedTokens: 0,
      },
      figures,
    ),
  );
}

/** What each project used in a range, by its id. */
export async function readProjectsUsage(
  sql: Sql,
  organizationId: string,
  range: MetricsRange,
): Promise<Map<string, UsageFigures>> {
  const rows = await sql<(UsageFigures & { projectId: string })[]>`
    SELECT project_id AS "projectId", ${projectFigures(sql)}
    FROM app.project_usage
    WHERE org_id = ${organizationId} AND granularity = 'daily'
      AND period_key >= ${range.from} AND period_key <= ${range.to}
    GROUP BY project_id
  `;
  return new Map(rows.map(({ projectId, ...figures }) => [projectId, figures]));
}

/** What one project used in a range, day by day, and in the days before it:
 * its chats, its agents' runs and its automations. The caller has checked
 * that the reader may see the project. */
export async function readProjectUsage(
  sql: Sql,
  args: { organizationId: string; projectId: string; range: MetricsRange },
): Promise<ProjectUsage> {
  const { range } = args;
  const rows = await sql<UsagePoint[]>`
    SELECT period_key AS "day", ${projectFigures(sql)}
    FROM app.project_usage
    WHERE org_id = ${args.organizationId} AND project_id = ${args.projectId}
      AND granularity = 'daily'
      AND period_key >= ${previousRange(range).from}
      AND period_key <= ${range.to}
    GROUP BY period_key
  `;
  const days = new Map(rows.map((row) => [row.day, row]));
  return {
    current: sumFigures(rows.filter((row) => row.day >= range.from)),
    previous: sumFigures(rows.filter((row) => row.day < range.from)),
    series: daysOf(range).map((day) =>
      Object.assign({ day }, sumFigures([]), days.get(day)),
    ),
  };
}

/** The identities of this organization's team, project and organization keys
 * among the subjects: no person, so no active user. */
async function readApiKeyIdentities(
  sql: Sql,
  organizationId: string,
  userIds: string[],
): Promise<Map<string, UsageApiKeyIdentity>> {
  const keys = await sql<(UsageApiKeyIdentity & { userId: string })[]>`
    SELECT o.principal_user_id AS "userId", o.owner_kind AS "kind",
           t."name" AS "teamName", p.name AS "projectName"
    FROM app.api_key_owners o
    LEFT JOIN "team" t ON t."id" = o.team_id
    LEFT JOIN app.projects p ON p.id = o.project_id
    WHERE o.org_id = ${organizationId} AND o.owner_kind <> 'member'
      AND o.principal_user_id = ANY(${userIds})
  `;
  return new Map(
    keys.map(({ userId, ...identity }) => [userId, identity] as const),
  );
}
