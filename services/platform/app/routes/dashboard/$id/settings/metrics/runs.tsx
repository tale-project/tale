import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';

import { MetricsPane } from '@/app/features/metrics/components/metrics-pane';
import { useMetricsRoute } from '@/app/features/metrics/hooks/use-metrics-route';
import { RunsPage } from '@/app/features/metrics/runs/runs-page';
import { warmMetrics } from '@/app/features/metrics/warm-metrics';
import { automationSlugToParam } from '@/lib/automations/slug';

export const Route = createFileRoute('/dashboard/$id/settings/metrics/runs')({
  loaderDeps: ({ search }) => search,
  loader: ({ context, params, deps }) =>
    warmMetrics(context, params.id, deps, ['runs']),
  component: RunsRoute,
});

function RunsRoute() {
  const input = useMetricsRoute();
  const navigate = useNavigate();
  const { organizationId } = input;
  const openAutomation = useCallback(
    (name: string) => {
      void navigate({
        to: '/dashboard/$id/automations/$automationSlug',
        params: {
          id: organizationId,
          automationSlug: automationSlugToParam(name),
        },
      });
    },
    [navigate, organizationId],
  );
  return (
    <MetricsPane>
      <RunsPage {...input} onOpenAutomation={openAutomation} />
    </MetricsPane>
  );
}
