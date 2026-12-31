import { createFileRoute } from '@tanstack/react-router';

import { MetricsPane } from '@/app/features/metrics/components/metrics-pane';
import { useMetricsRoute } from '@/app/features/metrics/hooks/use-metrics-route';
import { OverviewPage } from '@/app/features/metrics/overview/overview-page';
import { warmMetrics } from '@/app/features/metrics/warm-metrics';

export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/overview',
)({
  loaderDeps: ({ search }) => search,
  loader: ({ context, params, deps }) =>
    warmMetrics(context, params.id, deps, [
      'usage',
      'chats',
      'runs',
      'projects',
    ]),
  component: OverviewRoute,
});

function OverviewRoute() {
  const input = useMetricsRoute();
  return (
    <MetricsPane>
      <OverviewPage {...input} />
    </MetricsPane>
  );
}
