/** The usage page's read against a real PostgreSQL: whole however much was
 * booked, by team, by project, and at OpenRouter's prices. */
import { randomUUID } from 'node:crypto';

import { addDays, type MetricsRange } from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
import type { UsageFigures } from '../../../lib/shared/usage-metrics.ts';
import { buildPeriodKeyFromTimestamp } from '../../core/governance/helpers.ts';
import { openRouterPriceOf } from '../../core/lib/providers/price_overlay.ts';
import { incrementUsageLedger } from './service.ts';
import { getOrgUsageMetricsPg, readProjectUsage } from './usage-metrics.ts';
import { readUsageRows, type UsageDimension } from './usage-rows.ts';

const DAY = 24 * 60 * 60 * 1000;

/** The last `days` UTC days, today included. */
function lastDays(today: string, days: number): MetricsRange {
  return { from: addDays(today, 1 - days), to: today };
}

export async function checkUsageMetricsBuckets(
  sql: Sql,
  ctx: { userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  // Private synthetic org: this lane cannot alter another lane's usage.
  const orgId = `itest-usage-${randomUUID()}`;
  const now = Date.now();
  const today = buildPeriodKeyFromTimestamp('daily', now);
  try {
    // 90 days × 250 API keys = 22,500 DAILY rows. API keys are deliberately
    // distinct on the ledger's unique key, but not a usage-page dimension.
    await sql`
      INSERT INTO app.usage_ledger (
        org_id, user_id, period_key, granularity, api_key_id, agent_slug,
        model, provider, input_tokens, output_tokens, total_tokens,
        cost_estimate_cents, request_count, updated_at_ms
      )
      SELECT ${orgId}, ${ctx.userId},
             (${today}::date - day)::text, 'daily', 'key-' || key,
             'usage-proof', 'usage-model', 'usage-provider', 10, 5, 15, 2, 1, ${now}::bigint
      FROM generate_series(0, 89) AS day
      CROSS JOIN generate_series(1, 250) AS key
    `;
    // Prior days can share a display week/month with the current window;
    // future days share today's display bucket. Neither belongs in totals.
    await sql`
      INSERT INTO app.usage_ledger (
        org_id, user_id, period_key, granularity, agent_slug, model, provider,
        cost_estimate_cents, request_count, updated_at_ms
      )
      SELECT ${orgId}, ${ctx.userId}, (${today}::date - day)::text,
             'daily', 'usage-proof', 'usage-model', 'usage-provider',
             CASE WHEN day BETWEEN 90 AND 179 THEN 7 ELSE 999 END,
             1, ${now}::bigint
      FROM generate_series(90, 180) AS day
      UNION ALL
      SELECT ${orgId}, ${ctx.userId}, (${today}::date + 1)::text,
             'daily', 'usage-proof', 'usage-model', 'usage-provider', 999, 1, ${now}::bigint
    `;
    const count = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM app.usage_ledger
      WHERE org_id = ${orgId} AND period_key BETWEEN
        (${today}::date - 89)::text AND ${today}
    `;
    record(
      'usage buckets: fixture exceeds 20,000 daily rows',
      count[0]?.count === 22_500,
      JSON.stringify(count),
    );

    const range = lastDays(today, 90);
    const metrics = await getOrgUsageMetricsPg(sql, orgId, { range });
    record(
      'usage buckets: complete 90-day totals',
      metrics.summary.requests === 22_500 &&
        metrics.summary.inputTokens === 225_000 &&
        metrics.summary.outputTokens === 112_500 &&
        metrics.summary.tokens === 337_500 &&
        metrics.summary.costCents === 45_000 &&
        metrics.summary.activeUsers === 1,
      JSON.stringify(metrics.summary),
    );
    record(
      'usage buckets: the series has every UTC day, and the days before stay apart',
      metrics.previous.requests === 90 &&
        metrics.previous.costCents === 630 &&
        metrics.previous.activeUsers === 1 &&
        metrics.series.length === 90 &&
        metrics.series[0]?.day === range.from &&
        metrics.series.at(-1)?.day === range.to &&
        metrics.series.every(
          (point) =>
            point.requests === 250 &&
            point.tokens === 3_750 &&
            point.costCents === 500,
        ),
      JSON.stringify({ previous: metrics.previous, series: metrics.series }),
    );
    record(
      'usage buckets: people, assistants, models and providers add up to the total',
      metrics.people.length === 1 &&
        metrics.people[0]?.userId === ctx.userId &&
        metrics.people[0]?.requests === 22_500 &&
        metrics.people[0]?.costCents === 45_000 &&
        metrics.assistants.length === 1 &&
        metrics.assistants[0]?.agentSlug === 'usage-proof' &&
        metrics.assistants[0]?.requests === 22_500 &&
        metrics.models.length === 1 &&
        metrics.models[0]?.model === 'usage-model' &&
        metrics.models[0]?.provider === 'usage-provider' &&
        metrics.models[0]?.tokens === 337_500 &&
        metrics.providers[0]?.tokens === 337_500,
      JSON.stringify({
        people: metrics.people,
        assistants: metrics.assistants,
        models: metrics.models,
        providers: metrics.providers,
      }),
    );
    // A range that ended in the past is as whole as one that ends today.
    const past = {
      from: addDays(range.from, 10),
      to: addDays(range.from, 19),
    };
    const earlier = await getOrgUsageMetricsPg(sql, orgId, { range: past });
    record(
      'usage buckets: any days of the past can be asked for',
      earlier.summary.requests === 2_500 &&
        earlier.previous.requests === 2_500 &&
        earlier.previousRange.from === range.from &&
        earlier.series.length === 10,
      JSON.stringify({ range: past, summary: earlier.summary }),
    );
    // The API's plain rows are the same usage, a page at a time.
    const pages = await Promise.all(
      [0, 60].map((offset) =>
        readUsageRows(sql, orgId, {
          ...range,
          filter: {},
          by: ['day', 'model'],
          limit: 60,
          offset,
        }),
      ),
    );
    const rows = pages.flatMap((page) => page.rows);
    record(
      'usage rows: the pages hold every row once, in order, beside the whole total',
      rows.length === 90 &&
        rows.every(
          (row, index) =>
            row.keys[0] === addDays(range.from, index) &&
            row.keys[1] === 'usage-model' &&
            row.requests === 250,
        ) &&
        pages.every(({ total }) => total.costCents === 45_000),
      JSON.stringify({ rows: rows.length, total: pages[0]?.total }),
    );
    const filtered = await getOrgUsageMetricsPg(sql, orgId, {
      range,
      filter: { model: ['other-model'] },
    });
    const foreign = await getOrgUsageMetricsPg(sql, `${orgId}-foreign`, {
      range,
    });
    record(
      'usage buckets: filters and tenant isolation survive SQL aggregation',
      filtered.summary.requests === 0 &&
        foreign.summary.requests === 0 &&
        foreign.previous.requests === 0 &&
        foreign.people.length === 0,
      JSON.stringify({ filtered: filtered.summary, foreign: foreign.summary }),
    );
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${orgId}`;
    // The same model/dimensions can hold LLM, transcription and TTS rows:
    // summing their discriminators together would relabel the LLM spend.
    await sql`
      INSERT INTO app.usage_ledger (
        org_id, user_id, period_key, granularity, api_key_id, model, provider,
        audio_duration_sec, character_count, request_count, updated_at_ms
      )
      SELECT ${orgId}, ${ctx.userId}, ${today}, 'daily', 'kind-' || kind,
             'mixed-model', 'mixed-provider',
             CASE WHEN kind = 2 THEN 10 ELSE 0 END,
             CASE WHEN kind = 3 THEN 100 ELSE 0 END, 1, ${now}::bigint
      FROM generate_series(1, 3) AS kind
    `;
    const mixed = await getOrgUsageMetricsPg(sql, orgId, { range });
    record(
      'usage buckets: aggregation preserves positive audio/character classification',
      mixed.summary.requests === 3 &&
        mixed.models[0]?.requests === 1 &&
        mixed.voiceModels[0]?.requests === 1 &&
        mixed.voiceModels[0]?.characters === 100 &&
        mixed.assistants.length === 3,
      JSON.stringify({
        models: mixed.models,
        voice: mixed.voiceModels,
        assistants: mixed.assistants,
      }),
    );
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${orgId}`;
    // An organization of any size reads whole: every person is counted.
    await sql`
      INSERT INTO app.usage_ledger (
        org_id, user_id, period_key, granularity, request_count, updated_at_ms
      )
      SELECT ${orgId}, 'bucket-user-' || subject, ${today}, 'daily', 1, ${now}::bigint
      FROM generate_series(1, 20001) AS subject
    `;
    const large = await getOrgUsageMetricsPg(sql, orgId, { range });
    record(
      'usage buckets: more than 20,000 people are all counted, none left out',
      large.summary.requests === 20_001 &&
        large.summary.activeUsers === 20_001 &&
        large.people.length === 20_001,
      JSON.stringify(large.summary),
    );
  } finally {
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${orgId}`;
  }
}

/**
 * Usage by team and by project, and at OpenRouter's prices: who and where are
 * those of the moment a call was made, each row of the totals counts once
 * however many teams and projects share it, and what was booked before the
 * ledger could say is counted the way the page explains.
 */
export async function checkUsageBreakdown(
  sql: Sql,
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const suffix = randomUUID();
  const orgId = `itest-breakdown-${suffix}`;
  const id = (name: string) => `itest-${name}-${suffix}`;
  const now = Date.now();
  const day = (daysAgo: number) =>
    buildPeriodKeyFromTimestamp('daily', now - daysAgo * DAY);
  const WEEK = { range: lastDays(day(0), 7) };
  const people = ['ada', 'ben', 'cleo'].map(id);
  const [ada = '', ben = '', cleo = ''] = people;
  const [finance, sales] = [id('finance'), id('sales')];
  const [audit, launch] = [id('audit'), id('launch')];
  const figures = (row: UsageFigures | undefined) =>
    row === undefined ? null : [row.requests, row.tokens, row.costCents];
  try {
    await sql`
      INSERT INTO "organization" ("id", "name", "slug", "createdAt")
      VALUES (${orgId}, 'Usage breakdown', ${orgId}, now())
    `;
    for (const person of people) {
      await sql`
        INSERT INTO "user" ("id", "name", "email", "emailVerified",
                            "createdAt", "updatedAt")
        VALUES (${person}, ${person}, ${`${person}@example.test`}, true,
                now(), now())
      `;
    }
    for (const team of [finance, sales]) {
      await sql`
        INSERT INTO "team" ("id", "name", "organizationId", "createdAt",
                            "updatedAt")
        VALUES (${team}, ${team}, ${orgId}, now(), now())
      `;
    }
    const join = (team: string, person: string) => sql`
      INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
      VALUES (${randomUUID()}, ${team}, ${person}, now())
    `;
    await join(finance, ada);
    await join(sales, ada);
    await join(finance, ben);
    for (const project of [audit, launch]) {
      await sql`
        INSERT INTO app.projects (
          id, org_id, name, created_by, created_at_ms, updated_at_ms
        ) VALUES (${project}, ${orgId}, ${project}, ${ada}, ${now}, ${now})
      `;
    }

    const sonnet = { provider: 'anthropic', model: 'claude-sonnet-5-5' };
    const book = (entry: Partial<Parameters<typeof incrementUsageLedger>[1]>) =>
      incrementUsageLedger(sql, {
        organizationId: orgId,
        userId: ada,
        ...sonnet,
        inputTokens: 1_000_000,
        cachedInputTokens: 800_000,
        outputTokens: 10_000,
        costEstimateCents: 40,
        source: 'chat',
        timestamp: now,
        ...entry,
      });
    await book({ projectIds: [audit] });
    // A coding agent on a subscription, for an automation of two projects.
    await book({
      userId: ben,
      source: 'agent',
      runtime: 'claude-code',
      billing: 'subscription',
      costEstimateCents: 0,
      projectIds: [audit, launch],
    });
    // A model OpenRouter does not offer, outside every project.
    await book({
      userId: cleo,
      provider: 'local',
      model: `own-${suffix}`,
      costEstimateCents: 5,
    });
    await book({
      userId: '__automation__',
      source: 'automation',
      costEstimateCents: 2,
      projectIds: [launch],
    });
    // Ben moves: what he used before stays with the team he used it in.
    await sql`DELETE FROM "teamMember" WHERE "userId" = ${ben}`;
    await join(sales, ben);

    const TOKENS = 1_010_000;
    const metrics = await getOrgUsageMetricsPg(sql, orgId, WEEK);
    const team = (teamId: string | null) =>
      figures(metrics.teams.find((row) => row.teamId === teamId));
    const project = (projectId: string | null) =>
      figures(metrics.projects.find((row) => row.projectId === projectId));
    record(
      'usage by team: counted where the person was, in each of their teams, and once in the total [GOV-R26]',
      JSON.stringify(team(finance)) === JSON.stringify([2, 2 * TOKENS, 40]) &&
        JSON.stringify(team(sales)) === JSON.stringify([1, TOKENS, 40]) &&
        // Cleo, who is in none, and the run nobody started.
        JSON.stringify(team(null)) === JSON.stringify([2, 2 * TOKENS, 7]) &&
        metrics.teams.find((row) => row.teamId === finance)?.name === finance &&
        metrics.summary.requests === 4 &&
        metrics.summary.tokens === 4 * TOKENS &&
        metrics.summary.costCents === 47,
      JSON.stringify({ teams: metrics.teams, summary: metrics.summary }),
    );
    record(
      'usage by project: an automation of two projects counts in both, and what is outside stands apart [GOV-R26]',
      JSON.stringify(project(audit)) === JSON.stringify([2, 2 * TOKENS, 40]) &&
        JSON.stringify(project(launch)) ===
          JSON.stringify([2, 2 * TOKENS, 2]) &&
        JSON.stringify(project(null)) === JSON.stringify([1, TOKENS, 5]) &&
        metrics.projects.find((row) => row.projectId === audit)?.name === audit,
      JSON.stringify(metrics.projects),
    );

    // 200,000 plain, 800,000 cached, 10,000 out, at the price in use.
    const price = openRouterPriceOf(sonnet.provider, sonnet.model);
    const listed =
      ((price?.inputCentsPerMillion ?? 0) * 200_000 +
        (price?.cacheReadCentsPerMillion ?? 0) * 800_000 +
        (price?.outputCentsPerMillion ?? 0) * 10_000) /
      1_000_000;
    const near = (a: number | undefined, b: number) =>
      a !== undefined && Math.abs(a - b) < 0.0001;
    record(
      'usage at OpenRouter’s prices: a subscription’s worth shows, and a model without a price is named apart [GOV-R25]',
      listed > 0 &&
        near(metrics.summary.listCostCents, 3 * listed) &&
        near(metrics.summary.subscriptionListCostCents, listed) &&
        metrics.summary.subscriptionTokens === TOKENS &&
        metrics.summary.unpricedTokens === TOKENS &&
        metrics.summary.cachedInputTokens === 3_200_000 &&
        near(
          metrics.projects.find((row) => row.projectId === launch)
            ?.listCostCents,
          2 * listed,
        ) &&
        metrics.olderUsage === undefined,
      `listed=${listed} ${JSON.stringify(metrics.summary)}`,
    );

    record(
      'usage by source: what asked for the calls, and the runtime that did the work',
      JSON.stringify(
        metrics.sources.map((row) => [row.source, row.runtime, row.requests]),
      ) ===
        JSON.stringify(
          // Chat has two rows' worth: Ada's and Cleo's, the latter unpriced.
          [
            ['chat', null, 2],
            ['agent', 'claude-code', 1],
            ['automation', null, 1],
          ],
        ),
      JSON.stringify(metrics.sources),
    );

    const narrowings: [MetricsFilter, requests: number, people: number][] = [
      [{ team: [finance] }, 2, 2],
      [{ team: [finance, sales] }, 2, 2],
      [{ project: [launch] }, 2, 1],
      [{ team: [sales], project: [launch] }, 0, 0],
      [
        { project: [launch], provider: ['anthropic'], model: [sonnet.model] },
        2,
        1,
      ],
      [{ provider: ['local'] }, 1, 1],
      [{ provider: ['local', 'anthropic'] }, 4, 3],
      [{ source: ['agent'] }, 1, 1],
      [{ source: ['agent', 'automation'] }, 2, 1],
      [{ source: ['agent'], runtime: ['codex'] }, 0, 0],
      [{ runtime: ['claude-code'] }, 1, 1],
      [{ person: [ada, cleo] }, 2, 2],
      [{ person: ['__automation__'] }, 1, 0],
      [{ billing: ['subscription'] }, 1, 1],
      [{ billing: ['metered'] }, 3, 2],
      [{ team: [id('elsewhere')] }, 0, 0],
    ];
    const narrowed = await Promise.all(
      narrowings.map(async ([filter]) => {
        const [read, plain] = await Promise.all([
          getOrgUsageMetricsPg(sql, orgId, { ...WEEK, filter }),
          readUsageRows(sql, orgId, {
            ...WEEK.range,
            filter,
            by: ['day'],
            limit: 10,
            offset: 0,
          }),
        ]);
        // The page and the API narrow the very same rows.
        return plain.total.requests === read.summary.requests
          ? [read.summary.requests, read.summary.activeUsers]
          : ['page and rows disagree'];
      }),
    );
    record(
      'usage narrowed by any facet counts that alone, on the page and in the rows',
      JSON.stringify(narrowed) ===
        JSON.stringify(narrowings.map(([, ...want]) => want)),
      JSON.stringify(narrowed),
    );

    const by = async (...dimensions: UsageDimension[]) => {
      const { rows } = await readUsageRows(sql, orgId, {
        ...WEEK.range,
        filter: {},
        by: dimensions,
        limit: 50,
        offset: 0,
      });
      return rows.map((row) =>
        Array.of<string | number | null>(...row.keys, row.requests),
      );
    };
    const [byTeam, bySource, byMonth] = await Promise.all([
      by('team'),
      by('source', 'runtime', 'billing'),
      by('month'),
    ]);
    const inTeams = new Map(byTeam.map(([key, requests]) => [key, requests]));
    record(
      'usage rows: broken down the way it was asked for, a call in each of its teams',
      byTeam.length === 3 &&
        inTeams.get(finance) === 2 &&
        inTeams.get(sales) === 1 &&
        inTeams.get(null) === 2 &&
        JSON.stringify(bySource) ===
          JSON.stringify([
            ['agent', 'claude-code', 'subscription', 1],
            ['automation', null, 'metered', 1],
            ['chat', null, 'metered', 2],
          ]) &&
        JSON.stringify(byMonth) === JSON.stringify([[day(0).slice(0, 7), 4]]),
      JSON.stringify({ byTeam, bySource, byMonth }),
    );

    // What the ledger booked before it knew teams, projects and prices: the
    // first day of the window, the last day before it, and one with a door
    // form for a user id.
    const older = (userId: string, daysAgo: number, cents: number) => sql`
      INSERT INTO app.usage_ledger (
        org_id, user_id, period_key, granularity, model, provider,
        input_tokens, output_tokens, total_tokens, cost_estimate_cents,
        request_count, updated_at_ms
      ) VALUES (
        ${orgId}, ${userId}, ${day(daysAgo)}, 'daily', ${sonnet.model},
        ${sonnet.provider}, 90, 10, 100, ${cents}, 1, ${now}
      )
    `;
    await older(`user:${ben}`, 6, 11);
    await older(ada, 7, 500);
    await older(cleo, 6, 0);
    await sql`
      INSERT INTO app.project_usage (
        org_id, project_id, granularity, period_key, input_tokens,
        output_tokens, total_tokens, cost_estimate_cents, request_count,
        updated_at_ms
      ) VALUES (${orgId}, ${audit}, 'daily', ${day(6)}, 90, 10, 100, 11, 1, ${now})
    `;
    const mixed = await getOrgUsageMetricsPg(sql, orgId, WEEK);
    const mixedTeam = (teamId: string | null) =>
      figures(mixed.teams.find((row) => row.teamId === teamId));
    const mixedAudit = mixed.projects.find((row) => row.projectId === audit);
    record(
      'usage booked before the ledger named teams counts under today’s, at what it cost, and says so',
      // Ben is in sales now; his own rows since keep finance.
      JSON.stringify(mixedTeam(sales)) ===
        JSON.stringify([2, TOKENS + 100, 51]) &&
        JSON.stringify(mixedTeam(finance)) ===
          JSON.stringify([2, 2 * TOKENS, 40]) &&
        JSON.stringify(mixedTeam(null)) ===
          JSON.stringify([3, 2 * TOKENS + 100, 7]) &&
        mixed.summary.costCents === 58 &&
        near(mixed.summary.listCostCents, 3 * listed + 11) &&
        // The one that cost nothing has no such figure.
        mixed.summary.unpricedTokens === TOKENS + 100 &&
        mixed.previous.costCents === 500 &&
        mixed.summary.activeUsers === 3 &&
        mixed.olderUsage?.detailedSince === day(0),
      JSON.stringify({
        teams: mixed.teams,
        summary: mixed.summary,
        previous: mixed.previous,
        older: mixed.olderUsage,
      }),
    );
    record(
      'a project’s total reaches back past the ledger’s own rows, and nothing is guessed to be outside',
      JSON.stringify(figures(mixedAudit)) ===
        JSON.stringify([3, 2 * TOKENS + 100, 51]) &&
        near(mixedAudit?.listCostCents, 2 * listed + 11) &&
        !mixed.projects.some((row) => row.projectId === null),
      JSON.stringify(mixed.projects),
    );

    const own = await readProjectUsage(sql, {
      organizationId: orgId,
      projectId: audit,
      ...WEEK,
    });
    const foreign = await readProjectUsage(sql, {
      organizationId: `${orgId}-other`,
      projectId: audit,
      ...WEEK,
    });
    // A window that starts after the older bucket has it as what came before.
    await sql`
      UPDATE app.project_usage SET period_key = ${day(9)}
      WHERE org_id = ${orgId} AND period_key = ${day(6)}
    `;
    const later = await readProjectUsage(sql, {
      organizationId: orgId,
      projectId: audit,
      ...WEEK,
    });
    record(
      'a project’s own page reads the same total, with the window before beside it, in its organization alone',
      own.current.tokens === mixedAudit?.tokens &&
        own.current.requests === mixedAudit.requests &&
        near(own.current.listCostCents, mixedAudit.listCostCents) &&
        own.previous.tokens === 0 &&
        own.series.length === 7 &&
        own.series[0]?.tokens === 100 &&
        own.series.at(-1)?.tokens === 2 * TOKENS &&
        later.current.tokens === 2 * TOKENS &&
        later.previous.tokens === 100 &&
        foreign.current.tokens === 0,
      JSON.stringify({ own, later, foreign }),
    );
  } finally {
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.project_usage WHERE org_id = ${orgId}`;
    await sql`DELETE FROM app.projects WHERE org_id = ${orgId}`;
    await sql`DELETE FROM "teamMember" WHERE "userId" = ANY(${people})`;
    await sql`DELETE FROM "team" WHERE "organizationId" = ${orgId}`;
    await sql`DELETE FROM "user" WHERE "id" = ANY(${people})`;
    await sql`DELETE FROM "organization" WHERE "id" = ${orgId}`;
  }
}
