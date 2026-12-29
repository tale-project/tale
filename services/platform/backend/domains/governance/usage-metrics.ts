import type { Sql } from 'postgres';

import type {
  OrgUsageMetrics,
  ProjectUsage,
  UsageApiKeyIdentity,
} from '../../../lib/shared/usage-metrics.ts';
import {
  foldOrgUsageMetrics,
  sumFigures,
  windowKeysFor,
  type GetOrgUsageMetricsArgs,
  type PeriodDays,
  type UsageAggregate,
} from '../../core/governance/get_org_usage_metrics.ts';

/**
 * The usage page's read of the ledger. The database adds every row up, once
 * per section of the page, so the figures are whole however much was booked;
 * the fold (`core/governance/get_org_usage_metrics.ts`) names and orders them.
 *
 * Reporting windows are cut on DAILY keys and only then grouped into the
 * chart's weeks or months: a partial week must not pull the prior window's
 * spend into the current cards.
 *
 * Rows booked before the ledger knew teams, projects, cached tokens and
 * OpenRouter's prices (`billing IS NULL`, 0246) count under the teams their
 * person is in today, and at OpenRouter's prices as what they cost — which
 * was the same vendor's price; one that cost nothing has no such figure and
 * counts as unpriced.
 */
export async function getOrgUsageMetricsPg(
  sql: Sql,
  organizationId: string,
  args: Omit<GetOrgUsageMetricsArgs, 'organizationId'>,
): Promise<OrgUsageMetrics> {
  const now = Date.now();
  const window = windowKeysFor(args.periodDays, now);
  const filtered =
    args.agentSlug !== undefined ||
    args.model !== undefined ||
    args.provider !== undefined ||
    args.teamId !== undefined;
  const [aggregates, projectBuckets] = await Promise.all([
    readAggregates(sql, organizationId, args, window),
    // A project's own buckets reach back as far as the ledger does; the
    // ledger's rows name their projects only since 0246.
    filtered || args.projectId !== undefined
      ? null
      : readProjectBuckets(sql, organizationId, window),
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
              // of the window says so.
              (row.key === null && !older),
          ),
          ...projectBuckets,
        ],
    args,
    now,
    {
      users: async (ids) => {
        const rows = await sql<{ id: string; name: string | null }[]>`
          SELECT "id", "name" FROM "user" WHERE "id" = ANY(${ids})
        `;
        return namesOf(rows);
      },
      // Project agents book under their id (`governance/README.md`); the
      // Top assistants table shows the agent's name. Slugs that are no
      // project agent (a chat assistant, an automation, a sentinel) stay.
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

type WindowKeys = ReturnType<typeof windowKeysFor>;

/**
 * Every section of the page out of one scan of the ledger's daily rows. The
 * filters bind the scan itself, so each section answers for the same usage. A
 * row's team and project sets are taken apart for their own sections alone:
 * the totals count each row once.
 */
async function readAggregates(
  sql: Sql,
  organizationId: string,
  args: Omit<GetOrgUsageMetricsArgs, 'organizationId'>,
  window: WindowKeys,
): Promise<UsageAggregate[]> {
  const rows = await sql<UsageAggregate[]>`
    WITH members AS (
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
    ), ledger AS (
      SELECT booked.period_key >= ${window.currentStart} AS "current",
             CASE ${args.granularity}
               WHEN 'weekly' THEN to_char(booked.period_key::date, 'IYYY-"W"IW')
               WHEN 'monthly' THEN substring(booked.period_key, 1, 7)
               ELSE booked.period_key
             END AS chart_key,
             booked.user_id, booked.agent_slug, booked.model, booked.provider,
             coalesce(booked.team_ids, members.team_ids, '{}') AS team_ids,
             booked.project_ids,
             booked.connector_name IS NOT NULL AS connector,
             coalesce(booked.audio_duration_sec > 0, false) AS audio,
             coalesce(booked.character_count > 0, false) AS speech,
             booked.billing IS NULL AND booked.total_tokens > 0 AS older,
             booked.billing = 'subscription' AS subscription,
             -- A connector call is counted as one, never as a model request:
             -- rows booked before that rule carry a request.
             CASE WHEN booked.connector_name IS NULL
               THEN booked.request_count ELSE 0 END AS requests,
             booked.input_tokens, booked.cached_input_tokens, booked.cache_write_tokens,
             booked.output_tokens, booked.reasoning_tokens, booked.total_tokens,
             booked.estimated_tokens, booked.character_count, booked.cost_estimate_cents,
             CASE WHEN booked.billing IS NULL THEN booked.cost_estimate_cents
               ELSE booked.list_cost_cents END AS list_cost_cents,
             CASE WHEN booked.billing IS NOT NULL THEN booked.unpriced_tokens
               WHEN booked.cost_estimate_cents = 0 THEN booked.total_tokens
               ELSE 0 END AS unpriced_tokens
      FROM app.usage_ledger AS booked
      LEFT JOIN members ON booked.team_ids IS NULL
        AND members.user_id = regexp_replace(booked.user_id, '^(user|api-key):', '')
      WHERE booked.org_id = ${organizationId}
        AND booked.granularity = 'daily'
        AND booked.period_key >= ${window.scanStart}
        AND booked.period_key <= ${window.today}
        AND (${args.agentSlug ?? null}::text IS NULL
          OR booked.agent_slug = ${args.agentSlug ?? null})
        AND (${args.model ?? null}::text IS NULL
          OR booked.model = ${args.model ?? null})
        AND (${args.provider ?? null}::text IS NULL
          OR booked.provider = ${args.provider ?? null})
        AND (${args.teamId ?? null}::text IS NULL OR ${args.teamId ?? null}
          = ANY(coalesce(booked.team_ids, members.team_ids)))
        AND (${args.projectId ?? null}::text IS NULL
          OR ${args.projectId ?? null} = ANY(booked.project_ids))
    ), section AS (
      SELECT CASE
               WHEN GROUPING(chart_key) = 0 THEN 'series'
               WHEN GROUPING(user_id) = 0 THEN 'user'
               WHEN GROUPING(agent_slug) = 0 THEN 'agent'
               ELSE 'model'
             END AS name,
             "current",
             CASE
               WHEN GROUPING(chart_key) = 0 THEN chart_key
               WHEN GROUPING(user_id) = 0 THEN user_id
               WHEN GROUPING(agent_slug) = 0 THEN agent_slug
               ELSE model
             END AS key,
             provider, connector, audio, speech,
             bool_or(older) AS older,
             sum(requests) AS requests,
             sum(input_tokens) AS input_tokens,
             sum(cached_input_tokens) AS cached_input_tokens,
             sum(cache_write_tokens) AS cache_write_tokens,
             sum(output_tokens) AS output_tokens,
             sum(reasoning_tokens) AS reasoning_tokens,
             sum(total_tokens) AS total_tokens,
             sum(cost_estimate_cents) AS cost_cents,
             sum(list_cost_cents) AS list_cost_cents,
             sum(character_count) AS characters,
             sum(total_tokens) FILTER (WHERE subscription)
               AS subscription_tokens,
             sum(list_cost_cents) FILTER (WHERE subscription)
               AS subscription_list_cost_cents,
             sum(unpriced_tokens) AS unpriced_tokens,
             sum(estimated_tokens) AS estimated_tokens
      FROM ledger
      GROUP BY GROUPING SETS (
        ("current", chart_key, connector, audio, speech),
        ("current", user_id, connector, audio, speech),
        ("current", agent_slug, connector, audio, speech),
        ("current", provider, model, connector, audio, speech)
      )
      UNION ALL
      SELECT split.name, true, split.id, NULL, false, false, false,
             bool_or(older), sum(requests), sum(input_tokens),
             sum(cached_input_tokens), sum(cache_write_tokens),
             sum(output_tokens), sum(reasoning_tokens), sum(total_tokens),
             sum(cost_estimate_cents), sum(list_cost_cents), 0, 0, 0, 0, 0
      FROM ledger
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
    SELECT name AS "section", "current", key, provider, connector, audio, speech,
           older, requests::float8 AS "requests",
           input_tokens::float8 AS "inputTokens",
           cached_input_tokens::float8 AS "cachedInputTokens",
           cache_write_tokens::float8 AS "cacheWriteTokens",
           output_tokens::float8 AS "outputTokens",
           reasoning_tokens::float8 AS "reasoningTokens",
           total_tokens::float8 AS "tokens",
           cost_cents::float8 AS "costCents",
           list_cost_cents::float8 AS "listCostCents",
           coalesce(characters, 0)::float8 AS "characters",
           coalesce(subscription_tokens, 0)::float8 AS "subscriptionTokens",
           coalesce(subscription_list_cost_cents, 0)::float8
             AS "subscriptionListCostCents",
           unpriced_tokens::float8 AS "unpricedTokens",
           estimated_tokens::float8 AS "estimatedTokens"
    FROM section
  `;
  return [...rows];
}

/** The projects' own daily buckets, added up over a window. One that was
 * filled before 0246 says nothing of OpenRouter's prices: like the ledger's
 * older rows, it counts there as what it cost. */
async function readProjectBuckets(
  sql: Sql,
  organizationId: string,
  window: Pick<WindowKeys, 'currentStart' | 'today'> & {
    /** This project alone, with the window before beside the current one. */
    only?: { projectId: string; scanStart: string };
  },
): Promise<UsageAggregate[]> {
  const projectId = window.only?.projectId ?? null;
  const rows = await sql<UsageAggregate[]>`
    SELECT 'project' AS "section",
           period_key >= ${window.currentStart} AS "current",
           project_id AS key,
           NULL AS provider, false AS connector, false AS audio,
           false AS speech, false AS older,
           sum(request_count)::float8 AS "requests",
           sum(input_tokens)::float8 AS "inputTokens",
           sum(cached_input_tokens)::float8 AS "cachedInputTokens",
           sum(cache_write_tokens)::float8 AS "cacheWriteTokens",
           sum(output_tokens)::float8 AS "outputTokens",
           sum(reasoning_tokens)::float8 AS "reasoningTokens",
           sum(total_tokens)::float8 AS "tokens",
           sum(cost_estimate_cents)::float8 AS "costCents",
           sum(CASE WHEN list_cost_cents = 0 AND unpriced_tokens = 0
             THEN cost_estimate_cents ELSE list_cost_cents END)::float8
             AS "listCostCents",
           0 AS "characters", 0 AS "subscriptionTokens",
           0 AS "subscriptionListCostCents",
           sum(unpriced_tokens)::float8 AS "unpricedTokens",
           sum(estimated_tokens)::float8 AS "estimatedTokens"
    FROM app.project_usage
    WHERE org_id = ${organizationId} AND granularity = 'daily'
      AND period_key >= ${window.only?.scanStart ?? window.currentStart}
      AND period_key <= ${window.today}
      AND (${projectId}::text IS NULL OR project_id = ${projectId})
    GROUP BY project_id, 2
  `;
  return [...rows];
}

/** What one project used in the window, and in the one before it: its chats,
 * its agents' runs and its automations. The caller has checked that the
 * reader may see the project. */
export async function readProjectUsage(
  sql: Sql,
  args: { organizationId: string; projectId: string; periodDays: PeriodDays },
): Promise<ProjectUsage> {
  const { scanStart, currentStart, today } = windowKeysFor(
    args.periodDays,
    Date.now(),
  );
  const buckets = await readProjectBuckets(sql, args.organizationId, {
    currentStart,
    today,
    only: { projectId: args.projectId, scanStart },
  });
  return {
    current: sumFigures(buckets.filter((bucket) => bucket.current)),
    previous: sumFigures(buckets.filter((bucket) => !bucket.current)),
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
