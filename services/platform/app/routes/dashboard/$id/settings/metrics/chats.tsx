import { createFileRoute } from '@tanstack/react-router';

import { ChatsPage } from '@/app/features/metrics/chats/chats-page';
import { MetricsPane } from '@/app/features/metrics/components/metrics-pane';
import { useMetricsRoute } from '@/app/features/metrics/hooks/use-metrics-route';
import { warmMetrics } from '@/app/features/metrics/warm-metrics';

export const Route = createFileRoute('/dashboard/$id/settings/metrics/chats')({
  loaderDeps: ({ search }) => search,
  loader: ({ context, params, deps }) =>
    warmMetrics(context, params.id, deps, ['chats']),
  component: ChatsRoute,
});

function ChatsRoute() {
  const input = useMetricsRoute();
  return (
    <MetricsPane>
      <ChatsPage {...input} />
    </MetricsPane>
  );
}
