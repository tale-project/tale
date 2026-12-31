import { createFileRoute, redirect } from '@tanstack/react-router';

// The agents' turns are on the runs page. The redirect keeps old links and
// bookmarks working.
export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/external-turns',
)({
  loader: ({ params, location }) => {
    throw redirect({
      to: '/dashboard/$id/settings/metrics/runs',
      params: { id: params.id },
      search: location.search,
    });
  },
});
