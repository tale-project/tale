import { createFileRoute } from '@tanstack/react-router';

import { MetricsPane } from '@/app/features/metrics/components/metrics-pane';
import { useMetricsRoute } from '@/app/features/metrics/hooks/use-metrics-route';
import { UsagePage } from '@/app/features/metrics/usage/usage-page';
import { warmMetrics } from '@/app/features/metrics/warm-metrics';

export const Route = createFileRoute('/dashboard/$id/settings/metrics/usage')({
  loaderDeps: ({ search }) => search,
  loader: ({ context, params, deps }) =>
    warmMetrics(context, params.id, deps, ['usage']),
  component: UsageRoute,
});

function UsageRoute() {
  const input = useMetricsRoute();
  return (
    <MetricsPane>
      <UsagePage {...input} />
    </MetricsPane>
  );
}
