/** The usage page's read against a real PostgreSQL: whole however much was
 * booked, by team, by project, and at OpenRouter's prices. */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';

import type { UsageFigures } from '../../../lib/shared/usage-metrics.ts';
import { buildPeriodKeyFromTimestamp } from '../../core/governance/helpers.ts';
import { openRouterPriceOf } from '../../core/lib/providers/price_overlay.ts';
import { incrementUsageLedger } from './service.ts';
import { getOrgUsageMetricsPg, readProjectUsage } from './usage-metrics.ts';

const DAY = 24 * 60 * 60 * 1000;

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

    const totals: number[] = [];
    for (const granularity of ['daily', 'weekly', 'monthly'] as const) {
      const metrics = await getOrgUsageMetricsPg(sql, orgId, {
        granularity,
        periodDays: 90,
      });
      const expected = new Map<string, number>();
      for (let day = 89; day >= 0; day--) {
        const key = buildPeriodKeyFromTimestamp(granularity, now - day * DAY);
        expected.set(key, (expected.get(key) ?? 0) + 250);
      }
      record(
        `usage buckets: ${granularity} complete 90-day totals`,
        metrics.summary.totalRequests === 22_500 &&
          metrics.summary.totalInputTokens === 225_000 &&
          metrics.summary.totalOutputTokens === 112_500 &&
          metrics.summary.totalTokens === 337_500 &&
          metrics.summary.totalCostCents === 45_000 &&
          metrics.summary.activeUsers === 1,
        JSON.stringify(metrics.summary),
      );
      record(
        `usage buckets: ${granularity} UTC/ISO series and prior window stay isolated`,
        metrics.previousSummary.totalRequests === 90 &&
          metrics.previousSummary.totalCostCents === 630 &&
          metrics.previousSummary.activeUsers === 1 &&
          metrics.series.length === expected.size &&
          metrics.series.every(
            (point) =>
              point.requests === expected.get(point.periodKey) &&
              point.tokens === point.requests * 15 &&
              point.costCents === point.requests * 2,
          ),
        JSON.stringify({
          previous: metrics.previousSummary,
          series: metrics.series,
        }),
      );
      record(
        `usage buckets: ${granularity} preserves user, assistant and model breakdowns`,
        metrics.users.length === 1 &&
          metrics.users[0]?.userId === ctx.userId &&
          metrics.users[0]?.requests === 22_500 &&
          metrics.users[0]?.costCents === 45_000 &&
          metrics.topAgents.length === 1 &&
          metrics.topAgents[0]?.agentSlug === 'usage-proof' &&
          metrics.topAgents[0]?.requests === 22_500 &&
          metrics.topModels.length === 1 &&
          metrics.topModels[0]?.model === 'usage-model' &&
          metrics.topModels[0]?.provider === 'usage-provider' &&
          metrics.topModels[0]?.tokens === 337_500,
        JSON.stringify({
          users: metrics.users,
          agents: metrics.topAgents,
          models: metrics.topModels,
        }),
      );
      totals.push(metrics.summary.totalCostCents);
    }
    record(
      'usage buckets: all three granularities have equal complete totals',
      totals.every((total) => total === 45_000),
      JSON.stringify(totals),
    );
    const filtered = await getOrgUsageMetricsPg(sql, orgId, {
      granularity: 'monthly',
      periodDays: 90,
      model: 'other-model',
    });
    const foreign = await getOrgUsageMetricsPg(sql, `${orgId}-foreign`, {
      granularity: 'monthly',
      periodDays: 90,
    });
    record(
      'usage buckets: filters and tenant isolation survive SQL aggregation',
      filtered.summary.totalRequests === 0 &&
        foreign.summary.totalRequests === 0 &&
        foreign.previousSummary.totalRequests === 0 &&
        foreign.users.length === 0,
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
    const mixed = await getOrgUsageMetricsPg(sql, orgId, {
      granularity: 'monthly',
      periodDays: 90,
    });
    record(
      'usage buckets: aggregation preserves positive audio/character classification',
      mixed.summary.totalRequests === 3 &&
        mixed.topModels[0]?.requests === 1 &&
        mixed.topVoiceModels[0]?.requests === 1 &&
        mixed.topVoiceModels[0]?.characters === 100 &&
        mixed.topAgents.length === 3,
      JSON.stringify({
        models: mixed.topModels,
        voice: mixed.topVoiceModels,
        agents: mixed.topAgents,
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
    const large = await getOrgUsageMetricsPg(sql, orgId, {
      granularity: 'monthly',
      periodDays: 90,
    });
    record(
      'usage buckets: more than 20,000 people are all counted, none left out',
      large.summary.totalRequests === 20_001 &&
        large.summary.activeUsers === 20_001 &&
        large.users.length === 20_001,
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
  const WEEK = { granularity: 'daily', periodDays: 7 } as const;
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
        timestamp: now,
        ...entry,
      });
    await book({ projectIds: [audit] });
    // A coding agent on a subscription, for an automation of two projects.
    await book({
      userId: ben,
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
        metrics.summary.totalRequests === 4 &&
        metrics.summary.totalTokens === 4 * TOKENS &&
        metrics.summary.totalCostCents === 47,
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
        near(metrics.summary.totalListCostCents, 3 * listed) &&
        near(metrics.summary.subscriptionListCostCents, listed) &&
        metrics.summary.subscriptionTokens === TOKENS &&
        metrics.summary.unpricedTokens === TOKENS &&
        metrics.summary.totalCachedInputTokens === 3_200_000 &&
        near(
          metrics.projects.find((row) => row.projectId === launch)
            ?.listCostCents,
          2 * listed,
        ) &&
        metrics.olderUsage === undefined,
      `listed=${listed} ${JSON.stringify(metrics.summary)}`,
    );

    const narrowed = await Promise.all(
      [
        { teamId: finance },
        { projectId: launch },
        { teamId: sales, projectId: launch },
        { projectId: launch, provider: 'anthropic', model: sonnet.model },
        { teamId: id('elsewhere') },
      ].map(async (filter) => {
        const read = await getOrgUsageMetricsPg(sql, orgId, {
          ...WEEK,
          ...filter,
        });
        return [read.summary.totalRequests, read.summary.activeUsers];
      }),
    );
    record(
      'usage narrowed to a team or a project counts that alone, everywhere on the page',
      JSON.stringify(narrowed) ===
        JSON.stringify([
          [2, 2],
          [2, 1],
          [0, 0],
          [2, 1],
          [0, 0],
        ]),
      JSON.stringify(narrowed),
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
        mixed.summary.totalCostCents === 58 &&
        near(mixed.summary.totalListCostCents, 3 * listed + 11) &&
        // The one that cost nothing has no such figure.
        mixed.summary.unpricedTokens === TOKENS + 100 &&
        mixed.previousSummary.totalCostCents === 500 &&
        mixed.summary.activeUsers === 3 &&
        mixed.olderUsage?.detailedSince === day(0),
      JSON.stringify({
        teams: mixed.teams,
        summary: mixed.summary,
        previous: mixed.previousSummary,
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
      periodDays: 7,
    });
    const foreign = await readProjectUsage(sql, {
      organizationId: `${orgId}-other`,
      projectId: audit,
      periodDays: 7,
    });
    // A window that starts after the older bucket has it as what came before.
    await sql`
      UPDATE app.project_usage SET period_key = ${day(9)}
      WHERE org_id = ${orgId} AND period_key = ${day(6)}
    `;
    const later = await readProjectUsage(sql, {
      organizationId: orgId,
      projectId: audit,
      periodDays: 7,
    });
    record(
      'a project’s own page reads the same total, with the window before beside it, in its organization alone',
      own.current.tokens === mixedAudit?.tokens &&
        own.current.requests === mixedAudit.requests &&
        near(own.current.listCostCents, mixedAudit.listCostCents) &&
        own.previous.tokens === 0 &&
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
