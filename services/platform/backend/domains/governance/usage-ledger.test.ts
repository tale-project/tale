// @vitest-environment node

/**
 * `incrementUsageLedger` is the one writer of the ledger. What it promises:
 * every call lands in its day, week and month bucket with the tokens it used,
 * apart by share; with what it cost, and what the same tokens cost at
 * OpenRouter; under the teams the person was in and the projects it was made
 * in; and in each project's own buckets. A second booking on a bucket must
 * leave a column its lane never books as NULL — `0` seconds stamped on a chat
 * bucket made the usage page read it as a transcription and drop it from the
 * top models.
 */

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PriceSnapshot } from '../../../lib/shared/pricing/price-book.ts';
import { setRefreshedPrices } from '../../core/lib/providers/price_overlay.ts';
import {
  incrementUsageLedger,
  recordConnectorUsage,
  type UsageLedgerEntryInput,
} from './service.ts';

interface Statement {
  text: string;
  values: unknown[];
}

/** Answers the team lookup and keeps every statement. */
function capturingSql(teams: string[] = []): {
  sql: Sql;
  statements: Statement[];
} {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    return Promise.resolve(
      text.includes('FROM "teamMember"')
        ? teams.map((teamId) => ({ teamId }))
        : [],
    );
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the tag call is exercised by the ledger
  return { sql: tag as unknown as Sql, statements };
}

/** The rows a table was sent, by column name. */
function rowsOf(
  statements: readonly Statement[],
  table: string,
): Record<string, unknown>[] {
  return statements.flatMap(({ text, values }) => {
    const insert = new RegExp(
      `^INSERT INTO ${table.replace('.', '\\.')}\\b[^(]*\\(([^)]*)\\) VALUES \\(([^)]*)\\)`,
    ).exec(text);
    if (insert === null) return [];
    const columns = (insert[1] ?? '').split(',').map((name) => name.trim());
    // One placeholder per column, so the bindings line up.
    expect((insert[2] ?? '').split(',').map((part) => part.trim())).toEqual(
      columns.map(() => '?'),
    );
    return [Object.fromEntries(columns.map((name, at) => [name, values[at]]))];
  });
}

const LEDGER = 'app.usage_ledger_scoped';
const PROJECTS = 'app.project_usage';
const NOON = Date.UTC(2026, 9, 7, 12);

const ENTRY: UsageLedgerEntryInput = {
  organizationId: 'org_1',
  userId: 'user_1',
  source: 'chat',
  provider: 'vendor',
  model: 'model-1',
  inputTokens: 10,
  outputTokens: 5,
  costEstimateCents: 3,
  timestamp: NOON,
};

/** What OpenRouter asks for the one model these tests know: read after any
 * snapshot an image ships, so it is the one in use. */
const PRICES: PriceSnapshot = {
  source: 'openrouter',
  capturedAt: '2100-01-01T00:00:00.000Z',
  models: {
    'vendor/model-1': {
      pricing: {
        inputCentsPerMillion: 100,
        outputCentsPerMillion: 1_000,
        cacheReadCentsPerMillion: 10,
        tiers: [
          {
            abovePromptTokens: 200_000,
            inputCentsPerMillion: 200,
            outputCentsPerMillion: 1_000,
            cacheReadCentsPerMillion: 20,
          },
        ],
      },
    },
  },
};

beforeEach(() => {
  setRefreshedPrices(PRICES);
});
afterEach(() => {
  setRefreshedPrices(undefined);
});

describe('incrementUsageLedger', () => {
  it('books a call into its day, week and month, its tokens apart by share', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, {
      ...ENTRY,
      inputTokens: 1_000,
      cachedInputTokens: 700,
      cacheWriteInputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 30,
    });
    const rows = rowsOf(statements, LEDGER);
    expect(rows.map((row) => [row.granularity, row.period_key])).toEqual([
      ['daily', '2026-10-07'],
      ['weekly', '2026-W41'],
      ['monthly', '2026-10'],
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        org_id: 'org_1',
        user_id: 'user_1',
        input_tokens: 1_000,
        cached_input_tokens: 700,
        cache_write_tokens: 100,
        output_tokens: 50,
        reasoning_tokens: 30,
        // The shares are part of the two sums, never beside them.
        total_tokens: 1_050,
        estimated_tokens: 0,
        cost_estimate_cents: 3,
        request_count: 1,
        connector_call_count: 0,
        billing: 'metered',
      });
    }
  });

  it('leaves the audio and character columns NULL when neither side books them', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, ENTRY);
    const upserts = statements.filter(({ text }) => text.includes(LEDGER));
    // One upsert per period bucket, each keeping NULL + NULL as NULL and
    // only otherwise summing with `coalesce(…, 0)`.
    expect(upserts).toHaveLength(3);
    for (const { text } of upserts) {
      expect(text).toMatch(
        /character_count = CASE WHEN ledger\.character_count IS NULL AND EXCLUDED\.character_count IS NULL THEN NULL/,
      );
      expect(text).toMatch(
        /audio_duration_sec = CASE WHEN ledger\.audio_duration_sec IS NULL AND EXCLUDED\.audio_duration_sec IS NULL THEN NULL/,
      );
    }
  });

  it('adds every measure to the bucket it finds, and changes none of its dimensions', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, ENTRY);
    const upsert = statements.find(({ text }) => text.includes(LEDGER));
    const [target, update] = (upsert?.text.split('ON CONFLICT')[1] ?? '').split(
      'DO UPDATE SET',
    );
    for (const measure of [
      'input_tokens',
      'output_tokens',
      'total_tokens',
      'cached_input_tokens',
      'cache_write_tokens',
      'reasoning_tokens',
      'estimated_tokens',
      'unpriced_tokens',
      'cost_estimate_cents',
      'list_cost_cents',
      'request_count',
      'connector_call_count',
    ]) {
      expect(update).toContain(
        `${measure} = ledger.${measure} + EXCLUDED.${measure}`,
      );
    }
    expect(target).toContain("coalesce(provider, '')");
    expect(target).toContain('scope_key');
    expect(update).not.toMatch(
      /\b(provider|model|billing|team_ids|project_ids|scope_key) =/,
    );
  });

  it('names the teams the person was in, sorted, and nobody’s for an automation [GOV-R26]', async () => {
    const { sql, statements } = capturingSql(['team_b', 'team_a']);
    await incrementUsageLedger(sql, ENTRY);
    const lookup = statements.find(({ text }) =>
      text.includes('FROM "teamMember"'),
    );
    // Only teams of the organization the call was made in.
    expect(lookup?.values).toEqual(expect.arrayContaining(['org_1', 'user_1']));
    expect(rowsOf(statements, LEDGER)[0]).toMatchObject({
      team_ids: ['team_a', 'team_b'],
    });
  });

  it('keeps one bucket per set of teams and projects and way of paying', async () => {
    const keyOf = async (
      teams: string[],
      entry: Partial<UsageLedgerEntryInput> = {},
    ) => {
      const { sql, statements } = capturingSql(teams);
      await incrementUsageLedger(sql, { ...ENTRY, ...entry });
      const keys = new Set(
        rowsOf(statements, LEDGER).map((row) => row.scope_key),
      );
      expect(keys.size).toBe(1);
      return [...keys][0];
    };
    const plain = await keyOf([]);
    // The order the teams, or the projects, come in changes nothing.
    expect(await keyOf(['a', 'b'])).toBe(await keyOf(['b', 'a']));
    expect(await keyOf([], { projectIds: ['q', 'p', 'q'] })).toBe(
      await keyOf([], { projectIds: ['p', 'q'] }),
    );
    // A team is no project, and a subscription no metered call.
    const distinct = [
      plain,
      await keyOf(['a']),
      await keyOf([], { projectIds: ['a'] }),
      await keyOf([], { billing: 'subscription' }),
    ];
    expect(new Set(distinct).size).toBe(distinct.length);
  });

  it('books spend in a project into the project’s own buckets too [GOV-R14]', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, {
      ...ENTRY,
      cachedInputTokens: 4,
      projectIds: ['project_1'],
    });
    expect(rowsOf(statements, LEDGER)[0]).toMatchObject({
      project_ids: ['project_1'],
    });
    const project = rowsOf(statements, PROJECTS);
    expect(project.map((row) => [row.granularity, row.period_key])).toEqual([
      ['daily', '2026-10-07'],
      ['weekly', '2026-W41'],
      ['monthly', '2026-10'],
    ]);
    expect(project[0]).toMatchObject({
      org_id: 'org_1',
      project_id: 'project_1',
      input_tokens: 10,
      cached_input_tokens: 4,
      output_tokens: 5,
      total_tokens: 15,
      cost_estimate_cents: 3,
      request_count: 1,
    });
  });

  it('books spend outside a project into the ledger alone', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, ENTRY);
    expect(rowsOf(statements, PROJECTS)).toEqual([]);
    expect(rowsOf(statements, LEDGER)[0]).toMatchObject({ project_ids: [] });
  });

  it('books spend in several projects into each project’s buckets [GOV-R14]', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, {
      ...ENTRY,
      userId: '__automation__',
      projectIds: ['project_1', 'project_2', 'project_1'],
    });
    // Three periods for each project, a repeated id booked once — and one
    // ledger row per period, however many projects share it.
    expect(
      rowsOf(statements, PROJECTS)
        .map((row) => String(row.project_id))
        .toSorted(),
    ).toEqual([
      'project_1',
      'project_1',
      'project_1',
      'project_2',
      'project_2',
      'project_2',
    ]);
    expect(rowsOf(statements, LEDGER)).toHaveLength(3);
  });

  it('counts a connector call as one, never as a model request [GOV-R15]', async () => {
    const { sql, statements } = capturingSql();
    await recordConnectorUsage(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
      agentSlug: 'invoices/monthly',
      apiKeyId: 'key_1',
      connectorName: 'gmail',
      connectorOperation: 'send_message',
      costEstimateCents: 0,
      timestamp: NOON,
      projectIds: ['project_1'],
    });

    // The three ledger buckets alone: a project's buckets count requests,
    // tokens and cost, and a connector call adds none of them.
    expect(rowsOf(statements, PROJECTS)).toEqual([]);
    const rows = rowsOf(statements, LEDGER);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        api_key_id: 'key_1',
        connector_name: 'gmail',
        connector_operation: 'send_message',
        request_count: 0,
        connector_call_count: 1,
      });
    }
  });

  it('books the requests the entry says it is, one by default', async () => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, ENTRY);
    // A further model of the same agent turn: its tokens, no second request.
    await incrementUsageLedger(sql, { ...ENTRY, requestCount: 0 });
    const requests = rowsOf(statements, LEDGER).map((row) => row.request_count);
    expect(requests).toEqual([1, 1, 1, 0, 0, 0]);
  });
});

describe('what the same tokens cost at OpenRouter', () => {
  const listed = async (entry: Partial<UsageLedgerEntryInput>) => {
    const { sql, statements } = capturingSql();
    await incrementUsageLedger(sql, { ...ENTRY, ...entry });
    const row = rowsOf(statements, LEDGER)[0];
    return {
      cost: row?.cost_estimate_cents,
      list: row?.list_cost_cents,
      unpriced: row?.unpriced_tokens,
      estimated: row?.estimated_tokens,
    };
  };

  it('is worked out for a turn on a subscription, which cost nothing [GOV-R25]', async () => {
    await expect(
      listed({
        billing: 'subscription',
        costEstimateCents: 0,
        inputTokens: 100_000,
        cachedInputTokens: 80_000,
        outputTokens: 1_000,
      }),
    ).resolves.toEqual({
      cost: 0,
      // 20,000 at 100¢/M, 80,000 at 10¢/M, 1,000 out at 1,000¢/M.
      list: 2 + 0.8 + 1,
      unpriced: 0,
      estimated: 0,
    });
  });

  it('prices each call at its own prompt’s length', async () => {
    const calls = [
      { inputTokens: 150_000, outputTokens: 0 },
      { inputTokens: 250_000, outputTokens: 0 },
    ];
    // 150,000 at 100¢/M and 250,000 at 200¢/M.
    await expect(
      listed({ inputTokens: 400_000, outputTokens: 0, calls }),
    ).resolves.toMatchObject({ list: 15 + 50 });
    // The sum alone, of calls nobody knows, passes for short prompts.
    await expect(
      listed({ inputTokens: 400_000, outputTokens: 0 }),
    ).resolves.toMatchObject({ list: 40 });
  });

  it('is what it cost where OpenRouter served it, or no token was used', async () => {
    await expect(
      listed({ provider: 'openrouter', costEstimateCents: 7 }),
    ).resolves.toMatchObject({ cost: 7, list: 7, unpriced: 0 });
    await expect(
      listed({
        inputTokens: 0,
        outputTokens: 0,
        characterCount: 900,
        costEstimateCents: 2,
      }),
    ).resolves.toMatchObject({ cost: 2, list: 2, unpriced: 0 });
  });

  it('says which tokens it has no price for instead of guessing one', async () => {
    await expect(
      listed({ provider: 'local', model: 'our-own-model' }),
    ).resolves.toMatchObject({ cost: 3, list: 0, unpriced: 15 });
  });

  it('keeps apart the tokens the platform counted itself', async () => {
    await expect(listed({ estimated: true })).resolves.toMatchObject({
      estimated: 15,
    });
  });
});
