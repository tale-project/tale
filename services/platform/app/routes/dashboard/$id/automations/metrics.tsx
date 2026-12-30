import { createFileRoute, redirect } from '@tanstack/react-router';

// Automation metrics are a part of Settings → Metrics → Runs. The redirect
// keeps the links and bookmarks of the standalone page working, `?period=`
// included.
export const Route = createFileRoute('/dashboard/$id/automations/metrics')({
  loader: ({ params, location }) => {
    throw redirect({
      to: '/dashboard/$id/settings/metrics/runs',
      params: { id: params.id },
      search: { ...location.search, show: 'automations', by: 'automations' },
    });
  },
});
