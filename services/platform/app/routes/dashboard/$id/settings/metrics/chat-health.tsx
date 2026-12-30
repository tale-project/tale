import { createFileRoute, redirect } from '@tanstack/react-router';

// Chat health is the chats page. The redirect keeps old links and bookmarks
// working.
export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/chat-health',
)({
  loader: ({ params, location }) => {
    throw redirect({
      to: '/dashboard/$id/settings/metrics/chats',
      params: { id: params.id },
      search: location.search,
    });
  },
});
