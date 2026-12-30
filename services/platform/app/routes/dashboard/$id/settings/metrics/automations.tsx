import { createFileRoute, redirect } from '@tanstack/react-router';

// The automations' runs are on the runs page. The redirect keeps old links and
// bookmarks working, on the tab and the chart that show them.
export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/automations',
)({
  loader: ({ params, location }) => {
    throw redirect({
      to: '/dashboard/$id/settings/metrics/runs',
      params: { id: params.id },
      search: { ...location.search, show: 'automations', by: 'automations' },
    });
  },
});
