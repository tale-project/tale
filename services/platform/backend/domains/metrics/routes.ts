import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';

import type { Auth } from '../../auth/auth.ts';
import { isAdminRole } from '../../auth/membership.ts';
import { requireOrgMember, type OrgEnv } from '../../auth/org.ts';
import { requireSession } from '../../auth/session.ts';
import { rateLimitedResponse } from '../../lib/rate-limit-response.ts';
import {
  checkUserRateLimit,
  RateLimitExceededError,
  type RateLimitName,
} from '../../lib/rate-limit.ts';
import { getOrgUsageMetricsPg } from '../governance/usage-metrics.ts';
import { getProjectAuthContext, ProjectError } from '../projects/service.ts';
import { modelPriceStatus } from '../providers/model-prices.ts';
import { getProjectTaskMetrics } from '../tasks/metrics.ts';
import { getProjectListMetrics } from '../tasks/project-list-metrics.ts';
import { TaskError } from '../tasks/service.ts';
import { readChatMetrics } from './chats.ts';
import { readMetricsOptions } from './options.ts';
import { readPageQuery, readReportQuery } from './query.ts';
import { sendMetricsReport } from './report/index.ts';
import { readRunMetrics } from './runs.ts';
import type { MetricsQuery } from './scope.ts';

/**
 * /api/app/metrics — what the metrics pages show and the report prints, all
 * of it for whole UTC days (`from`, `to`) and narrowed the same way
 * (`METRICS_FACETS`). An owner's or an admin's, but for one project's own
 * figures, which whoever may read its tasks may read.
 */
export function createMetricsRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<OrgEnv> {
  const app = new Hono<OrgEnv>();
  app.use(requireSession(deps.auth), requireOrgMember(deps.sql));

  const requireAdmin = (c: Context<OrgEnv>): Response | null =>
    isAdminRole(c.get('orgMember').role)
      ? null
      : c.json({ error: 'admin role required' }, 403);

  const projectAuth = (c: Context<OrgEnv>) =>
    getProjectAuthContext(deps.sql, {
      organizationId: c.get('orgId'),
      userId: c.get('sessionBundle').user.id,
      role: c.get('orgMember').role,
    });

  /** An admin's read of the whole organization, for the days and the filter
   * the address names. */
  const adminRead = (
    path: string,
    read: (c: Context<OrgEnv>, query: MetricsQuery) => Promise<object>,
  ) =>
    app.get(path, async (c) => {
      const denied = requireAdmin(c);
      if (denied) return denied;
      const query = readPageQuery(c);
      return query instanceof Response ? query : c.json(await read(c, query));
    });

  adminRead('/usage', async (c, query) => {
    const [metrics, prices] = await Promise.all([
      getOrgUsageMetricsPg(deps.sql, c.get('orgId'), query),
      modelPriceStatus(deps.sql),
    ]);
    return { ...metrics, prices };
  });
  adminRead('/chats', (c, query) =>
    readChatMetrics(deps.sql, c.get('orgId'), query),
  );
  adminRead('/runs', (c, query) =>
    readRunMetrics(deps.sql, c.get('orgId'), query),
  );
  adminRead('/projects', async (c, { range, filter }) =>
    getProjectListMetrics(
      deps.sql,
      await projectAuth(c),
      range,
      filter?.project,
    ),
  );
  adminRead('/options', (c, { range }) =>
    readMetricsOptions(deps.sql, c.get('orgId'), range),
  );

  /** Counts one read of the person's against a rule: the answer to give when
   * they have had too many, or nothing. */
  const charge = async (
    c: Context<OrgEnv>,
    rule: RateLimitName,
  ): Promise<Response | null> => {
    try {
      await checkUserRateLimit(deps.sql, rule, c.get('sessionBundle').user.id);
      return null;
    } catch (error) {
      if (error instanceof RateLimitExceededError)
        return rateLimitedResponse(c, error);
      throw error;
    }
  };

  /** A project that is gone, or not the reader's to see, is a refusal and not
   * a fault. */
  const refusalOf = (c: Context<OrgEnv>, error: unknown): Response => {
    if (error instanceof TaskError || error instanceof ProjectError) {
      return c.json(
        { error: error.code, message: error.message },
        error.status,
      );
    }
    throw error;
  };

  app.get('/projects/:projectId', async (c) => {
    const query = readPageQuery(c);
    if (query instanceof Response) return query;
    const limited = await charge(c, 'metrics:project');
    if (limited) return limited;
    try {
      return c.json(
        await getProjectTaskMetrics(
          deps.sql,
          await projectAuth(c),
          c.req.param('projectId'),
          query.range,
        ),
      );
    } catch (error) {
      return refusalOf(c, error);
    }
  });

  app.get('/report', async (c) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    const query = readReportQuery(c);
    if (query instanceof Response) return query;
    const limited = await charge(c, 'metrics:report');
    if (limited) return limited;
    try {
      return await sendMetricsReport(deps.sql, await projectAuth(c), query);
    } catch (error) {
      return refusalOf(c, error);
    }
  });

  return app;
}
