import {
  metricsPeriodToParam,
  parseMetricsPeriodDays,
  type MetricsPeriodDays,
} from '@tale/ui/metrics/metrics-period';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';

import {
  UsageMetricsPage,
  type UsageScope,
} from '@/app/features/analytics/usage/usage-metrics-page';
import { usageSearchSchema } from '@/app/features/analytics/usage/usage-metrics-search';
import type {
  UsageGranularity,
  UsageMetric,
} from '@/app/features/analytics/usage/usage-trend-chart';
import { SettingsPage } from '@/app/features/settings/components/settings-page';
import { ensureOrgSettingsQuery } from '@/app/lib/loader-preload';

export const Route = createFileRoute('/dashboard/$id/settings/metrics/usage')({
  validateSearch: usageSearchSchema,
  loaderDeps: ({ search }) => ({
    periodDays: parseMetricsPeriodDays(search.period),
    granularity: search.granularity ?? 'daily',
    teamId: search.team,
    projectId: search.project,
  }),
  // Warm the aggregated metrics with the page's first-paint params (deep-linked
  // period / granularity / team / project) so a warm navigation paints real
  // cards+chart+tables instead of the skeleton. The database adds the ledger
  // up, so it is safe to await; never fail the transition on a transient/auth
  // error.
  loader: ({ context, params, deps }) =>
    ensureOrgSettingsQuery(
      context,
      params.id,
      'governance/queries:getOrgUsageMetrics',
      {
        organizationId: params.id,
        periodDays: deps.periodDays,
        granularity: deps.granularity,
        agentSlug: undefined,
        model: undefined,
        provider: undefined,
        teamId: deps.teamId,
        projectId: deps.projectId,
      },
    ).catch((error: unknown) => {
      console.warn('Failed to preload usage metrics', error);
    }),
  component: UsageRoute,
});

function UsageRoute() {
  const { id: organizationId } = Route.useParams();
  const { period, granularity, metric, team, project } = Route.useSearch();
  const navigate = useNavigate();

  const periodDays = parseMetricsPeriodDays(period);

  const handleChangePeriod = useCallback(
    (next: MetricsPeriodDays) => {
      void navigate({
        to: '/dashboard/$id/settings/metrics/usage',
        params: { id: organizationId },
        search: (previous) => ({
          ...previous,
          period: metricsPeriodToParam(next),
        }),
        replace: true,
      });
    },
    [navigate, organizationId],
  );

  const handleChangeGranularity = useCallback(
    (next: UsageGranularity) => {
      void navigate({
        to: '/dashboard/$id/settings/metrics/usage',
        params: { id: organizationId },
        search: (previous) => ({ ...previous, granularity: next }),
        replace: true,
      });
    },
    [navigate, organizationId],
  );
  const handleChangeMetric = useCallback(
    (next: UsageMetric) => {
      void navigate({
        to: '/dashboard/$id/settings/metrics/usage',
        params: { id: organizationId },
        search: (previous) => ({ ...previous, metric: next }),
        replace: true,
      });
    },
    [navigate, organizationId],
  );

  const handleChangeScope = useCallback(
    (next: UsageScope) => {
      void navigate({
        to: '/dashboard/$id/settings/metrics/usage',
        params: { id: organizationId },
        search: (previous) => ({
          ...previous,
          team: next.teamId,
          project: next.projectId,
        }),
        replace: true,
      });
    },
    [navigate, organizationId],
  );

  return (
    // `fullWidth`: `UsersTable`'s columns declare an explicit ~900px
    // size floor, wider than the `max-w-3xl` other settings pages
    // standardized on (#2567).
    <SettingsPage fullWidth>
      <UsageMetricsPage
        organizationId={organizationId}
        periodDays={periodDays}
        granularity={granularity ?? 'daily'}
        metric={metric ?? 'tokens'}
        scope={{ teamId: team, projectId: project }}
        onChangeScope={handleChangeScope}
        onChangeGranularity={handleChangeGranularity}
        onChangeMetric={handleChangeMetric}
        onChangePeriod={handleChangePeriod}
      />
    </SettingsPage>
  );
}
