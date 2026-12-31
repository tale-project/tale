import { createFileRoute, redirect } from '@tanstack/react-router';

// Ratings stand on the chats page, beside the replies they are about. The
// redirect keeps old links and bookmarks working, their filter included.
export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/feedback',
)({
  loader: ({ params, location }) => {
    throw redirect({
      to: '/dashboard/$id/settings/metrics/chats',
      params: { id: params.id },
      search: { ...location.search, show: 'ratings' },
    });
  },
});
