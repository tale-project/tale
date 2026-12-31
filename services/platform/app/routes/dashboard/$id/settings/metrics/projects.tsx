import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';

import { MetricsPane } from '@/app/features/metrics/components/metrics-pane';
import { useMetricsRoute } from '@/app/features/metrics/hooks/use-metrics-route';
import { ProjectListPage } from '@/app/features/metrics/projects/project-list-page';
import { ProjectPage } from '@/app/features/metrics/projects/project-page';
import { warmMetrics } from '@/app/features/metrics/warm-metrics';

export const Route = createFileRoute(
  '/dashboard/$id/settings/metrics/projects',
)({
  loaderDeps: ({ search }) => search,
  loader: ({ context, params, deps }) =>
    warmMetrics(context, params.id, deps, ['projects']),
  component: ProjectsRoute,
});

/** Every project side by side, or the one the filter names in full. */
function ProjectsRoute() {
  const input = useMetricsRoute();
  const [first, ...others] = input.scope.filter.project ?? [];
  const projectId = others.length === 0 ? first : undefined;
  const shown = projectId ?? 'all';
  const [visit, setVisit] = useState({ shown, arriving: false });
  if (visit.shown !== shown) setVisit({ shown, arriving: true });
  return (
    <MetricsPane>
      {projectId === undefined ? (
        <ProjectListPage {...input} arriving={visit.arriving} />
      ) : (
        <ProjectPage
          key={projectId}
          {...input}
          projectId={projectId}
          arriving={visit.arriving}
        />
      )}
    </MetricsPane>
  );
}
