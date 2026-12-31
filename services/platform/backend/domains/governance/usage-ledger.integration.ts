import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { addDays, utcDay } from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import { buildPeriodKeyFromTimestamp } from '../../core/governance/helpers.ts';
import { incrementUsageLedger } from './service.ts';
import { getOrgUsageMetricsPg } from './usage-metrics.ts';

export async function verifyProviderUsageLedger(sql: Sql): Promise<void> {
  const organizationId = `usage-provider-proof-${randomUUID()}`;
  const timestamp = Date.now();
  const entry = {
    organizationId,
    userId: '__automation__',
    inputTokens: 10,
    outputTokens: 5,
    source: 'automation',
    timestamp,
  } as const;
  const today = utcDay(timestamp);
  const range = { from: addDays(today, -6), to: today };
  try {
    await incrementUsageLedger(sql, {
      ...entry,
      model: 'shared-model',
      provider: 'provider-a',
      costEstimateCents: 10,
    });
    await incrementUsageLedger(sql, {
      ...entry,
      model: 'shared-model',
      provider: 'provider-b',
      costEstimateCents: 90,
    });
    const both = await getOrgUsageMetricsPg(sql, organizationId, { range });
    assert.equal(both.summary.costCents, 100);
    assert.equal(both.summary.requests, 2);
    assert.equal(both.models.length, 2);
    assert.deepEqual(
      both.providers.map(({ provider, costCents }) => [provider, costCents]),
      [
        ['provider-b', 90],
        ['provider-a', 10],
      ],
    );
    for (const [provider, cents] of [
      ['provider-a', 10],
      ['provider-b', 90],
    ] as const) {
      const filtered = await getOrgUsageMetricsPg(sql, organizationId, {
        range,
        filter: { provider: [provider], model: ['shared-model'] },
      });
      assert.equal(filtered.summary.requests, 1);
      assert.equal(filtered.summary.costCents, cents);
      assert.equal(filtered.models[0]?.provider, provider);
    }
    // Two values of one facet widen each other.
    const either = await getOrgUsageMetricsPg(sql, organizationId, {
      range,
      filter: { provider: ['provider-a', 'provider-b'] },
    });
    assert.equal(either.summary.costCents, 100);
    await incrementUsageLedger(sql, {
      ...entry,
      model: 'shared-model',
      provider: 'provider-a',
      costEstimateCents: 5,
    });
    await incrementUsageLedger(sql, {
      ...entry,
      model: 'distinct-model',
      provider: 'provider-b',
      costEstimateCents: 20,
    });
    for (const provider of [undefined, 'provider-a']) {
      await incrementUsageLedger(sql, {
        ...entry,
        model: 'unknown-provider-model',
        provider,
        costEstimateCents: 3,
      });
    }
    const metrics = await getOrgUsageMetricsPg(sql, organizationId, { range });
    assert.equal(metrics.summary.requests, 6);
    assert.equal(metrics.summary.costCents, 131);
    const repeated = metrics.models.find(
      (row) => row.provider === 'provider-a' && row.model === 'shared-model',
    );
    assert.equal(repeated?.requests, 2);
    assert.equal(repeated?.costCents, 15);
    assert.equal(
      metrics.models.find((row) => row.model === 'distinct-model')?.costCents,
      20,
    );
    const aggregate = await sql<{ cents: number; requests: number }[]>`
      SELECT sum(cost_estimate_cents)::float8 AS cents,
             sum(request_count)::int AS requests
      FROM app.usage_ledger
      WHERE org_id = ${organizationId} AND granularity = 'daily'
    `;
    assert.equal(aggregate[0]?.cents, 131);
    assert.equal(aggregate[0]?.requests, 6);
    for (let booking = 0; booking < 2; booking++) {
      await sql`
        INSERT INTO app.usage_ledger (
          org_id, user_id, period_key, granularity, model, provider,
          request_count, cost_estimate_cents, updated_at_ms
        ) VALUES (
          ${organizationId}, ${entry.userId},
          ${buildPeriodKeyFromTimestamp('daily', timestamp)}, 'daily',
          'shared-model', 'provider-a', 1, 2, ${timestamp}
        )
        ON CONFLICT (
          org_id, user_id, period_key,
          coalesce(team_id, ''), coalesce(agent_slug, ''), coalesce(model, ''),
          coalesce(api_key_id, ''), coalesce(connector_name, ''),
          coalesce(connector_operation, '')
        ) DO UPDATE SET
          request_count = app.usage_ledger.request_count + 1,
          cost_estimate_cents = app.usage_ledger.cost_estimate_cents
            + EXCLUDED.cost_estimate_cents
      `;
    }
    const rolling = await getOrgUsageMetricsPg(sql, organizationId, {
      range,
      filter: { provider: ['provider-a'], model: ['shared-model'] },
    });
    assert.equal(rolling.summary.requests, 4);
    assert.equal(rolling.summary.costCents, 19);
    assert.equal(rolling.models.length, 1);
  } finally {
    await sql`DELETE FROM app.usage_ledger WHERE org_id = ${organizationId}`;
    const remaining = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM app.usage_ledger
      WHERE org_id = ${organizationId}
    `;
    assert.equal(remaining[0]?.count, 0);
  }
}
