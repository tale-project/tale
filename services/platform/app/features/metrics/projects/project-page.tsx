'use client';

import { Alert } from '@tale/ui/alert';
import { SkeletonBox } from '@tale/ui/skeleton';
import { Text } from '@tale/ui/text';
import { AlertTriangle, ChevronLeft } from 'lucide-react';
import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import { PROJECT_FACETS } from '@/lib/shared/metrics-filter';
import {
  projectCards,
  projectCharts,
} from '@/lib/shared/metrics-views/projects';

import { MetricCards } from '../components/metric-cards';
import { MetricsChart } from '../components/metrics-chart';
import { MetricsPage, type MetricsPageInput } from '../components/metrics-page';
import { useProjectMetrics } from '../hooks/queries';
import { useMetricsWords } from '../hooks/use-metrics-words';

/** One project: what was finished and how fast, how often people had to step
 * in, how the board filled and emptied, and what the project used of AI. */
export function ProjectPage({
  projectId,
  arriving,
  ...input
}: MetricsPageInput & { projectId: string; arriving: boolean }) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const project = useProjectMetrics(organizationId, projectId, scope);
  const { data } = project;
  const charts = useMemo(() => projectCharts(words, data), [words, data]);
  return (
    <MetricsPage
      {...input}
      title={t('groups.projects')}
      facets={PROJECT_FACETS}
      reads={[project]}
      sections={['projects']}
      arriving={arriving}
      lead={
        <div className="flex flex-col items-start gap-1">
          <button
            type="button"
            onClick={() => onSearch({ project: undefined })}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex min-h-6 items-center gap-0.5 rounded-sm px-1 text-sm focus-visible:ring-2 focus-visible:outline-none"
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
            {t('projects.back')}
          </button>
          <h2 className="text-foreground text-lg font-semibold">
            <SkeletonBox>{data?.project.name ?? '…'}</SkeletonBox>
          </h2>
          {data?.capped === true && (
            <Alert
              variant="warning"
              icon={AlertTriangle}
              description={t('projects.capped')}
            />
          )}
        </div>
      }
    >
      <MetricCards cards={projectCards(words, data)} />
      <MetricsChart
        title={t('projects.chart.title')}
        range={scope.range}
        views={charts}
        search={search}
        onSearch={onSearch}
      />
      <Text as="p" variant="muted" className="text-xs">
        {t('projects.note')}
      </Text>
    </MetricsPage>
  );
}
