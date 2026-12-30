import { createHash } from 'node:crypto';

import type { MetricsRange } from '@tale/ui/metrics/metrics-range';
import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';

import {
  AGENT_RUN_FACETS,
  CHAT_FACETS,
  METRICS_FACETS,
  PROJECT_FACETS,
  type MetricsFacet,
  type MetricsFilter,
} from '../../lib/shared/metrics-filter.ts';
import { isAdminRole } from '../auth/membership.ts';
import {
  readUsageRows,
  USAGE_DIMENSIONS,
  type UsageDimension,
  type UsageRow,
} from '../domains/governance/usage-rows.ts';
import { readChatMetrics } from '../domains/metrics/chats.ts';
import { readFilterNames } from '../domains/metrics/options.ts';
import {
  isIssue,
  readFilter,
  readRange,
  readSections,
  type QueryIssue,
} from '../domains/metrics/query.ts';
import { sendMetricsReport } from '../domains/metrics/report/index.ts';
import { readRunMetrics } from '../domains/metrics/runs.ts';
import { getProjectTaskMetrics } from '../domains/tasks/metrics.ts';
import { getProjectListMetrics } from '../domains/tasks/project-list-metrics.ts';
import {
  chargeLane,
  domainErrorResponse,
  invalidQueryResponse,
  loadRestProject,
  mintCursor,
  PAGE_QUERY,
  queryFilter,
  readIntegerCursor,
  readPageLimit,
  readQuery,
  restProjectAuth,
  RestRefusal,
  type RestEnv,
} from './shared.ts';

/**
 * The metrics as plain data — what Settings → Metrics shows, for whole UTC
 * days (`from`, `to`) and narrowed by the same facets — and its PDF report.
 * All of it is an owner's or an admin's, but for one project's own figures,
 * which whoever may read the project may read.
 */

/** A facet takes fifty values of up to 300 characters, with their commas. */
const FACET_LENGTH = 15_050;

/** As many dimensions as a row may be broken down by at once. */
const MOST_DIMENSIONS = 5;

const TIME_DIMENSIONS: ReadonlySet<UsageDimension> = new Set([
  'day',
  'week',
  'month',
]);

const RANGE_QUERY = {
  from: queryFilter(10).optional(),
  to: queryFilter(10).optional(),
};

const facetQuery = (facets: readonly MetricsFacet[]) =>
  Object.fromEntries(
    facets.map((facet) => [facet, queryFilter(FACET_LENGTH).optional()]),
  );

function refuse(c: Context<RestEnv>, issue: QueryIssue): Response {
  return invalidQueryResponse(
    c,
    'INVALID_QUERY',
    `invalid query: "${issue.path}" ${issue.message}`,
    [issue],
  );
}

/** The days and the filter of a request that may name `facets`, beside the
 * parameters of its own it declares in `more`. */
function readMetricsQuery(
  c: Context<RestEnv>,
  facets: readonly MetricsFacet[],
  more: Parameters<typeof readQuery>[1] = {},
):
  | {
      range: MetricsRange;
      filter: MetricsFilter;
      params: Record<string, unknown>;
    }
  | Response {
  const params = readQuery(c, {
    ...RANGE_QUERY,
    ...facetQuery(facets),
    ...more,
  });
  if (params instanceof Response) return params;
  const values: Record<string, unknown> = params;
  const text = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const range = readRange({ from: text('from'), to: text('to') });
  if (isIssue(range)) return refuse(c, range);
  const filter = readFilter(
    Object.fromEntries(facets.map((facet) => [facet, text(facet)])),
  );
  if (isIssue(filter)) return refuse(c, filter);
  return { range, filter, params: values };
}

/** `day,team` as the dimensions it names, in the order given: a row sorts by
 * the first one first. */
export function readGroupBy(
  value: string | undefined,
): UsageDimension[] | QueryIssue {
  const names = [
    ...new Set(
      (value ?? 'day')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== ''),
    ),
  ];
  const dimensions = names.flatMap(
    (name) => USAGE_DIMENSIONS.find((known) => known === name) ?? [],
  );
  const issue = (message: string): QueryIssue => ({ path: 'groupBy', message });
  if (dimensions.length !== names.length || dimensions.length === 0) {
    return issue(`takes one or more of ${USAGE_DIMENSIONS.join(', ')}`);
  }
  if (dimensions.length > MOST_DIMENSIONS) {
    return issue(`takes at most ${MOST_DIMENSIONS} dimensions`);
  }
  if (dimensions.filter((name) => TIME_DIMENSIONS.has(name)).length > 1) {
    return issue('takes one of day, week and month, not several');
  }
  return dimensions;
}

/** The dimensions whose value is an id or a slug that has a name. */
const NAMED: ReadonlySet<string> = new Set([
  'team',
  'project',
  'person',
  'runtime',
  'provider',
  'agent',
]);

function isNamed(
  dimension: UsageDimension,
): dimension is UsageDimension & MetricsFacet {
  return NAMED.has(dimension);
}

/** The rows as objects: each dimension under its name, an id with the name
 * people know it by beside it. */
async function describeRows(
  sql: Sql,
  organizationId: string,
  by: readonly UsageDimension[],
  rows: readonly UsageRow[],
): Promise<Record<string, unknown>[]> {
  const valuesOf = (index: number) => [
    ...new Set(rows.flatMap((row) => row.keys[index] ?? [])),
  ];
  const names = await readFilterNames(
    sql,
    organizationId,
    Object.fromEntries(
      by.flatMap((dimension, index) =>
        isNamed(dimension) ? [[dimension, valuesOf(index)]] : [],
      ),
    ),
  );
  return rows.map(({ keys, ...figures }) => ({
    ...Object.fromEntries(
      by.flatMap((dimension, index) => {
        // An empty text is what the ledger keeps for "none".
        const value = keys[index] === '' ? null : (keys[index] ?? null);
        return isNamed(dimension)
          ? [
              [dimension, value],
              [
                `${dimension}Name`,
                value === null ? null : (names[dimension]?.get(value) ?? null),
              ],
            ]
          : [[dimension, value]];
      }),
    ),
    ...figures,
  }));
}

export function createMetricsRestRoutes(deps: { sql: Sql }): Hono<RestEnv> {
  const app = new Hono<RestEnv>();
  const { sql } = deps;

  /** Before the query is read: a caller without the right learns nothing. */
  const requireAdmin = (c: Context<RestEnv>): void => {
    if (!isAdminRole(c.get('role'))) {
      throw new RestRefusal(
        `Role "${c.get('role')}" cannot read the organization's metrics — an organization owner or admin is required.`,
        403,
        'ROLE_FORBIDDEN',
      );
    }
  };

  app.get('/metrics/usage', async (c) => {
    try {
      requireAdmin(c);
      const query = readMetricsQuery(c, METRICS_FACETS, {
        ...PAGE_QUERY,
        groupBy: queryFilter(120).optional(),
      });
      if (query instanceof Response) return query;
      const { range, filter, params } = query;
      const by = readGroupBy(
        typeof params.groupBy === 'string' ? params.groupBy : undefined,
      );
      if (!Array.isArray(by)) return refuse(c, by);
      const limit = readPageLimit(c, { fallback: 100, max: 1000 });
      if (limit instanceof Response) return limit;
      // A cursor counts rows, so it only means something for the very days,
      // filter and breakdown it was answered for.
      const list = `metrics-usage:${createHash('sha256')
        .update(JSON.stringify([range, filter, by]))
        .digest('hex')}`;
      const offset = readIntegerCursor(c, list) ?? 0;
      if (offset instanceof Response) return offset;
      const organizationId = c.get('organizationId');
      const { rows, total } = await readUsageRows(sql, organizationId, {
        ...range,
        filter,
        by,
        limit: limit + 1,
        offset,
      });
      const isDone = rows.length <= limit;
      return c.json({
        range,
        groupBy: by,
        total,
        page: await describeRows(sql, organizationId, by, rows.slice(0, limit)),
        isDone,
        continueCursor: isDone
          ? ''
          : mintCursor(c, list, String(offset + limit)),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/metrics/chats', async (c) => {
    try {
      requireAdmin(c);
      const query = readMetricsQuery(c, CHAT_FACETS);
      return query instanceof Response
        ? query
        : c.json(await readChatMetrics(sql, c.get('organizationId'), query));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/metrics/runs', async (c) => {
    try {
      requireAdmin(c);
      const query = readMetricsQuery(c, AGENT_RUN_FACETS);
      return query instanceof Response
        ? query
        : c.json(await readRunMetrics(sql, c.get('organizationId'), query));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/metrics/projects', async (c) => {
    try {
      requireAdmin(c);
      const query = readMetricsQuery(c, PROJECT_FACETS);
      return query instanceof Response
        ? query
        : c.json(
            await getProjectListMetrics(
              sql,
              await restProjectAuth(sql, c),
              query.range,
              query.filter.project,
            ),
          );
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/metrics/report', async (c) => {
    try {
      requireAdmin(c);
      const query = readMetricsQuery(c, METRICS_FACETS, {
        sections: queryFilter(60).optional(),
        locale: queryFilter(35).optional(),
      });
      if (query instanceof Response) return query;
      const { range, filter, params } = query;
      const sections = readSections(
        typeof params.sections === 'string' ? params.sections : undefined,
      );
      if (!Array.isArray(sections)) return refuse(c, sections);
      const limited = await chargeLane(sql, c, 'metrics:report');
      if (limited !== null) return limited;
      return await sendMetricsReport(sql, await restProjectAuth(sql, c), {
        range,
        filter,
        sections,
        locale: typeof params.locale === 'string' ? params.locale : 'en',
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  app.get('/projects/:id/metrics', async (c) => {
    try {
      const query = readMetricsQuery(c, []);
      if (query instanceof Response) return query;
      const auth = await restProjectAuth(sql, c);
      // A project the key cannot see is the 404 every project route answers.
      const { id } = await loadRestProject(sql, auth, c.req.param('id'));
      return c.json(await getProjectTaskMetrics(sql, auth, id, query.range));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  return app;
}
