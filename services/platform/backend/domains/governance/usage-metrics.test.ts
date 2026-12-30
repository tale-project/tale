// @vitest-environment node

/**
 * The usage page's read: the database adds the ledger up per section
 * (`usage-metrics.integration.ts` proves that against a real one), and this
 * is what becomes of its answers — which day a figure lands on, who counts as
 * a person, what a row is called, and what comes first.
 */

import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { AUTOMATION_SUBJECT_ID } from '../../../lib/shared/constants/usage.ts';
import { METRICS_FACETS } from '../../../lib/shared/metrics-filter.ts';
import type { UsageAggregate } from '../../core/governance/get_org_usage_metrics.ts';
import { getOrgUsageMetricsPg } from './usage-metrics.ts';

interface Statement {
  text: string;
  values: unknown[];
}

const LEDGER = 'SELECT name AS "section"';
const PROJECT_BUCKETS = 'FROM app.project_usage';

/** Answers by a piece of the statement; everything else is empty. */
function fakeSql(answers: Record<string, unknown[]>): {
  sql: Sql;
  statements: Statement[];
} {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ');
    statements.push({ text, values });
    const hit = Object.keys(answers).find((piece) => text.includes(piece));
    return Promise.resolve(hit === undefined ? [] : answers[hit]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the read exercises exactly the tag surface faked here
  return { sql: tag as unknown as Sql, statements };
}

/** One aggregate as the database answers it: a request of 15 tokens. */
function aggregate(
  section: UsageAggregate['section'],
  key: string | null,
  overrides: Partial<UsageAggregate> = {},
): UsageAggregate {
  return {
    section,
    current: true,
    key,
    provider: null,
    runtime: null,
    connector: false,
    audio: false,
    speech: false,
    older: false,
    requests: 1,
    inputTokens: 10,
    cachedInputTokens: 4,
    cacheWriteTokens: 0,
    outputTokens: 5,
    reasoningTokens: 1,
    tokens: 15,
    costCents: 1,
    listCostCents: 1,
    characters: 0,
    subscriptionTokens: 0,
    subscriptionListCostCents: 0,
    unpricedTokens: 0,
    estimatedTokens: 0,
    ...overrides,
  };
}

const WEEK = { range: { from: '2026-10-02', to: '2026-10-08' } };

/** A connector call: counted apart, never as a model request. */
const CONNECTOR_CALL: Partial<UsageAggregate> = {
  connector: true,
  requests: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  tokens: 0,
  costCents: 0,
  listCostCents: 0,
};

describe('getOrgUsageMetricsPg', () => {
  it('adds the range up once, from its series, with the days before it beside it', async () => {
    const { sql, statements } = fakeSql({
      [LEDGER]: [
        aggregate('series', '2026-10-08', {
          subscriptionTokens: 15,
          subscriptionListCostCents: 9,
          listCostCents: 9,
          costCents: 0,
        }),
        aggregate('series', '2026-10-02', {
          costCents: 4,
          listCostCents: 4,
          estimatedTokens: 15,
          unpricedTokens: 2,
        }),
        aggregate('series', '2026-10-01', { current: false, costCents: 7 }),
        // The same usage, seen by person and by source: never added again.
        aggregate('user', 'user_1', { requests: 2, tokens: 30 }),
        aggregate('source', 'chat', { requests: 2, tokens: 30 }),
      ],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    expect(metrics.range).toEqual(WEEK.range);
    expect(metrics.previousRange).toEqual({
      from: '2026-09-25',
      to: '2026-10-01',
    });
    expect(metrics.summary).toEqual({
      requests: 2,
      inputTokens: 20,
      cachedInputTokens: 8,
      cacheWriteTokens: 0,
      outputTokens: 10,
      reasoningTokens: 2,
      tokens: 30,
      costCents: 4,
      listCostCents: 13,
      activeUsers: 1,
      subscriptionTokens: 15,
      subscriptionListCostCents: 9,
      unpricedTokens: 2,
      estimatedTokens: 15,
    });
    expect(metrics.previous).toMatchObject({
      requests: 1,
      tokens: 15,
      costCents: 7,
      listCostCents: 1,
      activeUsers: 0,
    });
    // Every day of the range has its point, used or not.
    expect(metrics.series.map((point) => [point.day, point.requests])).toEqual([
      ['2026-10-02', 1],
      ['2026-10-03', 0],
      ['2026-10-04', 0],
      ['2026-10-05', 0],
      ['2026-10-06', 0],
      ['2026-10-07', 0],
      ['2026-10-08', 1],
    ]);
    // One scan of this organization's rows reaches over both.
    const scan = statements.find((s) =>
      s.text.includes('FROM app.usage_ledger AS entry'),
    );
    expect(scan?.values).toEqual(
      expect.arrayContaining(['org_1', '2026-09-25', '2026-10-08']),
    );
    expect(metrics).not.toHaveProperty('olderUsage');
  });

  it('names each team and project, the ones that are gone and the usage outside them included [GOV-R26]', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('team', 'team_a', { listCostCents: 5 }),
        aggregate('team', 'team_gone', { listCostCents: 2 }),
        aggregate('team', null, { listCostCents: 1 }),
        aggregate('project', null, { listCostCents: 1 }),
      ],
      [PROJECT_BUCKETS]: [
        aggregate('project', 'project_1', { listCostCents: 8 }),
      ],
      'FROM "team" WHERE': [{ id: 'team_a', name: 'Finance' }],
      'FROM app.projects WHERE': [{ id: 'project_1', name: 'Year end' }],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    expect(
      metrics.teams.map(({ teamId, name, listCostCents }) => ({
        teamId,
        name,
        listCostCents,
      })),
    ).toEqual([
      { teamId: 'team_a', name: 'Finance', listCostCents: 5 },
      { teamId: 'team_gone', name: null, listCostCents: 2 },
      { teamId: null, name: null, listCostCents: 1 },
    ]);
    expect(
      metrics.projects.map(({ projectId, name }) => [projectId, name]),
    ).toEqual([
      ['project_1', 'Year end'],
      [null, null],
    ]);
  });

  it('takes the projects’ own buckets, and the ledger’s rows only where something narrows the read', async () => {
    const answers = {
      [LEDGER]: [aggregate('project', 'project_1', { tokens: 100 })],
      [PROJECT_BUCKETS]: [aggregate('project', 'project_1', { tokens: 900 })],
    };
    const whole = fakeSql(answers);
    const all = await getOrgUsageMetricsPg(whole.sql, 'org_1', WEEK);
    // Never both: the buckets hold the same usage.
    expect(all.projects).toMatchObject([
      { projectId: 'project_1', tokens: 900 },
    ]);

    for (const facet of METRICS_FACETS) {
      const narrowed = fakeSql(answers);
      const metrics = await getOrgUsageMetricsPg(narrowed.sql, 'org_1', {
        ...WEEK,
        filter: { [facet]: ['a', 'b'] },
      });
      expect(metrics.projects, facet).toMatchObject([{ tokens: 100 }]);
      const asked = narrowed.statements.map((s) => s.text);
      expect(asked.some((text) => text.includes(PROJECT_BUCKETS))).toBe(false);
      // The scan itself is narrowed, to both values.
      const scan = narrowed.statements.find((s) =>
        s.text.includes('FROM app.usage_ledger AS entry'),
      );
      expect(scan?.values, facet).toContainEqual(['a', 'b']);
    }
  });

  it('says since when teams, projects and prices are recorded, and hides what older usage cannot tell', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('series', '2026-10-05', { older: true }),
        aggregate('series', '2026-10-08'),
        aggregate('project', null),
      ],
      'FROM app.usage_ledger_scoped': [{ day: '2026-10-07' }],
    });
    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);
    expect(metrics.olderUsage).toEqual({ detailedSince: '2026-10-07' });
    // "Not in a project" would be a guess while some rows do not say.
    expect(metrics.projects).toEqual([]);
  });

  it('puts subscription work, which costs nothing per call, where its worth puts it', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('user', 'metered', { costCents: 40, listCostCents: 40 }),
        aggregate('user', 'subscribed', { costCents: 0, listCostCents: 90 }),
        // No price at OpenRouter: it counts at what it cost.
        aggregate('user', 'own-gateway', { costCents: 60, listCostCents: 0 }),
      ],
    });
    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);
    expect(metrics.people.map((row) => row.userId)).toEqual([
      'subscribed',
      'own-gateway',
      'metered',
    ]);
  });

  it('counts nobody as active for a connector call alone [GOV-R15]', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('user', 'user_1'),
        aggregate('user', 'user_2', CONNECTOR_CALL),
        aggregate('agent', 'assistant'),
        aggregate('agent', 'assistant', CONNECTOR_CALL),
      ],
    });
    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);
    expect(metrics.summary.activeUsers).toBe(1);
    expect(metrics.assistants).toEqual([
      expect.objectContaining({ agentSlug: 'assistant', requests: 1 }),
    ]);
    expect(metrics.people.map((row) => row.userId)).toEqual(['user_1']);
  });

  it('names a project agent booked under its id and keeps the automation bucket out of the active users', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('user', 'user_1'),
        aggregate('user', AUTOMATION_SUBJECT_ID),
        aggregate('agent', 'agent-1'),
        aggregate('agent', 'invoices/monthly'),
        aggregate('agent', null),
        aggregate('agent', null, CONNECTOR_CALL),
      ],
      'FROM app.project_agents': [{ id: 'agent-1', name: 'Alice' }],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    // The sentinel is not a person.
    expect(metrics.summary.activeUsers).toBe(1);
    expect(metrics.people.map((row) => row.userId).toSorted()).toEqual(
      [AUTOMATION_SUBJECT_ID, 'user_1'].toSorted(),
    );
    const byAgent = new Map(metrics.assistants.map((a) => [a.agentSlug, a]));
    expect(byAgent.get('agent-1')).toMatchObject({ displayName: 'Alice' });
    expect(byAgent.get('invoices/monthly')).not.toHaveProperty('displayName');
    // Work without an assistant keeps its kind, and connector calls, which
    // are counted apart, are no assistant's row of zeros.
    expect([...byAgent.keys()].toSorted()).toEqual(
      ['__direct_api__', 'agent-1', 'invoices/monthly'].toSorted(),
    );
  });

  it('books a key that is not a person as its own row, and never as an active user [APIKEY-R9]', async () => {
    const { sql, statements } = fakeSql({
      [LEDGER]: [
        aggregate('user', 'user_1'),
        aggregate('user', 'key_identity'),
        aggregate('user', 'key_identity', { current: false }),
      ],
      'o.principal_user_id AS "userId"': [
        {
          userId: 'key_identity',
          kind: 'team',
          teamName: 'Finance',
          projectName: null,
        },
      ],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    // Its spend counts; the key is no person, in either window.
    expect(metrics.summary.activeUsers).toBe(1);
    expect(metrics.previous.activeUsers).toBe(0);
    const byUser = new Map(metrics.people.map((row) => [row.userId, row]));
    expect(byUser.get('key_identity')?.apiKey).toEqual({
      kind: 'team',
      teamName: 'Finance',
      projectName: null,
    });
    expect(byUser.get('user_1')).not.toHaveProperty('apiKey');
    // Only this organization's keys answer for its subjects.
    const read = statements.find((statement) =>
      statement.text.includes('o.principal_user_id AS "userId"'),
    );
    expect(read?.values[0]).toBe('org_1');
  });

  it('folds the legacy door forms onto the person and a trigger form onto the automation bucket', async () => {
    // Rows the workflow lane booked before it derived the subject from the
    // run's starter: the same member behind three `user_id` spellings, and
    // a trigger-started run under its trigger id.
    const { sql, statements } = fakeSql({
      [LEDGER]: [
        aggregate('user', 'user_1', { costCents: 100, listCostCents: 100 }),
        aggregate('user', 'user:user_1', { costCents: 10, listCostCents: 10 }),
        aggregate('user', 'api-key:user_1'),
        aggregate('user', 'trigger:trig_1', { costCents: 5, listCostCents: 5 }),
      ],
      'FROM "user"': [{ id: 'user_1', name: 'Larry' }],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    // One person, one row, the whole spend; the trigger's spend is the
    // automation bucket's; neither door form is an "active user".
    expect(metrics.summary.activeUsers).toBe(1);
    expect(metrics.people).toMatchObject([
      { userId: 'user_1', displayName: 'Larry', requests: 3, costCents: 111 },
      { userId: AUTOMATION_SUBJECT_ID, requests: 1, costCents: 5 },
    ]);
    // The name lookup asks for the bare id, never for a door form.
    const lookup = statements.find((s) => s.text.includes('FROM "user"'));
    const askedIds = lookup?.values[0];
    expect(askedIds).toContain('user_1');
    expect(askedIds).not.toContain('user:user_1');
    expect(askedIds).not.toContain('api-key:user_1');
  });

  it('keeps text, speech and transcription of one model apart', async () => {
    const of = (overrides: Partial<UsageAggregate>) =>
      aggregate('model', 'm', { provider: 'p', ...overrides });
    const { sql } = fakeSql({
      [LEDGER]: [
        of({ requests: 2, costCents: 20 }),
        of({ speech: true, characters: 500, costCents: 4 }),
        of({ audio: true, costCents: 3 }),
        // A search has no model to rank.
        aggregate('model', null, { connector: true }),
      ],
    });

    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);

    expect(metrics.models).toEqual([
      expect.objectContaining({ model: 'm', requests: 2, costCents: 20 }),
    ]);
    expect(metrics.voiceModels).toEqual([
      { provider: 'p', model: 'm', requests: 1, characters: 500, costCents: 4 },
    ]);
    // Whatever it served, it is the provider's.
    expect(metrics.providers).toEqual([
      expect.objectContaining({ provider: 'p', requests: 4, costCents: 27 }),
    ]);
  });

  it('tells what asked for the calls, a runtime apart from the next, and what nobody recorded', async () => {
    const { sql } = fakeSql({
      [LEDGER]: [
        aggregate('source', 'agent', { runtime: 'codex', listCostCents: 9 }),
        aggregate('source', 'agent', { runtime: 'claude-code' }),
        aggregate('source', 'chat', { listCostCents: 5 }),
        aggregate('source', null),
        aggregate('source', 'chat', { current: false }),
      ],
    });
    const metrics = await getOrgUsageMetricsPg(sql, 'org_1', WEEK);
    expect(
      metrics.sources.map(({ source, runtime, requests }) => [
        source,
        runtime,
        requests,
      ]),
    ).toEqual([
      ['agent', 'codex', 1],
      ['chat', null, 1],
      [null, null, 1],
      ['agent', 'claude-code', 1],
    ]);
  });
});
