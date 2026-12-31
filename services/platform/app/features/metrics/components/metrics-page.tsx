'use client';

import { Alert } from '@tale/ui/alert';
import { CatalogLoadError } from '@tale/ui/catalog/catalog-view';
import { cn } from '@tale/ui/cn';
import { FilterPanel } from '@tale/ui/filters/filter-panel';
import { MetricsFilterChips } from '@tale/ui/metrics/metrics-filter-chips';
import { MetricsRangePicker } from '@tale/ui/metrics/metrics-range-picker';
import { Skeletonize } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import type { UseQueryResult } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, type ReactNode } from 'react';

import { failureDetail } from '@/app/lib/backend/adapters';
import { readStateOf } from '@/app/lib/backend/read-state';
import { useT } from '@/lib/i18n/client';
import {
  METRICS_FACETS,
  metricsFilterParams,
  type MetricsFacet,
} from '@/lib/shared/metrics-filter';

import type { ReportSection } from '../download-report';
import { useMetricsOptions } from '../hooks/queries';
import { useMetricsFormat } from '../hooks/use-metrics-format';
import type { MetricsScope, MetricsSearch } from '../metrics-search';
import { useFilterChoices } from './filter-choices';
import { ReportButton } from './report-button';

/** What every metrics page is handed by its route. */
export interface MetricsPageInput {
  organizationId: string;
  search: MetricsSearch;
  /** Changes the address: a value of `undefined` takes one out. */
  onSearch: (patch: Partial<MetricsSearch>) => void;
  /** Today, as a UTC day. */
  today: string;
  scope: MetricsScope;
}

interface MetricsPageProps extends MetricsPageInput {
  /** Names the page for assistive technology. */
  title: string;
  /** What the page can be narrowed by. */
  facets: readonly MetricsFacet[];
  /** The reads its figures come from. */
  reads: readonly UseQueryResult[];
  /** The parts of the report its button prints. */
  sections: readonly ReportSection[];
  /** Between the toolbar and the figures: what one project is called. */
  lead?: ReactNode;
  /** The reader came here from another page at the same address — from the
   * list to one of the projects, or back: they start at its top, as on any
   * page they open. */
  arriving?: boolean;
  children: ReactNode;
}

const NO_FILTER = Object.fromEntries(
  METRICS_FACETS.map((facet) => [facet, undefined]),
);

/** Shows the pane a page scrolls in from its top. The pane alone:
 * `scrollIntoView` also moves the app's own frame, which has no scrollbar to
 * bring its header back with. */
function scrollPaneToTop(page: HTMLElement): void {
  let pane = page.parentElement;
  while (
    pane !== null &&
    !/auto|scroll/.test(window.getComputedStyle(pane).overflowY)
  ) {
    pane = pane.parentElement;
  }
  if (pane !== null) pane.scrollTop = 0;
}

/**
 * The frame of every metrics page: the days, the filter and the report in one
 * row, what is compared with what under it, a chip for each filter in use, and
 * the page's own cards, chart and tables below.
 *
 * It also speaks for the reads. The first one masks the page in place; other
 * days or another filter dim the figures until theirs arrive; a read that
 * failed is named with Try again, never passed off as zero — with the figures
 * under it when an earlier answer stands, and without any when none ever came.
 */
export function MetricsPage({
  organizationId,
  title,
  search,
  onSearch,
  today,
  scope,
  facets,
  reads,
  sections,
  lead,
  arriving = false,
  children,
}: MetricsPageProps) {
  const { t } = useT('metrics');
  const format = useMetricsFormat();
  const { data: options } = useMetricsOptions(organizationId, scope);
  const {
    sections: filters,
    chips,
    isEmpty: nothingToFilter,
  } = useFilterChoices({
    facets,
    filter: scope.filter,
    options,
    onSearch,
  });
  const clearFilter = useCallback(() => onSearch(NO_FILTER), [onSearch]);

  const states = reads.map((read) => ({ read, state: readStateOf(read) }));
  const failed = states.filter(({ state }) => state.unavailable || state.stale);
  const unavailable =
    states.length > 0 && states.every(({ state }) => state.unavailable);
  const loading =
    !unavailable &&
    states.some(({ read, state }) => read.isLoading && !state.unavailable);
  const updating = reads.some((read) => read.isPlaceholderData);

  // Where a Try again that worked hands its focus as the notice goes: the
  // page's region, around the figures it brought back.
  const regionRef = useRef<HTMLDivElement>(null);
  const focusRegion = useCallback(() => regionRef.current?.focus(), []);
  useEffect(() => {
    if (!arriving) return;
    if (regionRef.current !== null) scrollPaneToTop(regionRef.current);
    regionRef.current?.focus({ preventScroll: true });
  }, [arriving]);

  const notApplied = METRICS_FACETS.filter(
    (facet) =>
      !facets.includes(facet) && (scope.filter[facet]?.length ?? 0) > 0,
  );

  return (
    <div
      ref={regionRef}
      role="region"
      aria-label={title}
      tabIndex={-1}
      className="@container flex flex-col gap-5 outline-none"
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <MetricsRangePicker
            selection={search}
            today={today}
            onChange={({ period, from, to }) => onSearch({ period, from, to })}
            className="flex-1 @lg:flex-none"
          />
          <FilterPanel
            filters={filters}
            onClearAll={clearFilter}
            disabled={nothingToFilter}
          />
          <div className="@lg:ml-auto">
            <ReportButton
              query={{
                organizationId,
                ...scope.range,
                ...metricsFilterParams(scope.filter),
              }}
              sections={sections}
            />
          </div>
        </div>
        <Text as="p" variant="muted" className="text-xs">
          {t('compared', {
            range: format.range(scope.range),
            previous: format.range(scope.previous),
          })}
        </Text>
        <MetricsFilterChips
          chips={chips}
          onClearAll={clearFilter}
          clearAllLabel={t('filter.clear')}
          removeLabel={(label) => t('filter.remove', { filter: label })}
        />
      </div>

      {(failed.length > 0 || notApplied.length > 0) && (
        <div className="flex flex-col gap-3">
          {failed.length > 0 && (
            <CatalogLoadError
              // Each failure is announced again; Try again keeps its node,
              // and the focus on it, through a retry that fails again.
              failureKey={failed.reduce(
                (count, { state }) => count + state.failureCount,
                0,
              )}
              message={[
                t(
                  failed.some(({ state }) => state.unavailable)
                    ? 'errors.load'
                    : 'errors.refresh',
                ),
                failureDetail(failed[0]?.read.error),
              ]
                .filter(Boolean)
                .join(' ')}
              onRetry={() => {
                for (const { read } of failed) void read.refetch();
              }}
              isRetrying={failed.some(({ state }) => state.retrying)}
              onFocusLost={focusRegion}
            />
          )}
          {notApplied.length > 0 && (
            <Alert
              description={t('filter.notApplied', {
                facets: notApplied
                  .map((facet) => t(`filter.facets.${facet}`))
                  .join(', '),
              })}
            />
          )}
        </div>
      )}

      {lead}
      {unavailable ? null : (
        <Skeletonize loading={loading} label={title}>
          <div
            aria-busy={updating || undefined}
            className={cn(
              'flex flex-col gap-6 transition-opacity motion-reduce:transition-none',
              updating && 'opacity-60',
            )}
          >
            {children}
          </div>
        </Skeletonize>
      )}
    </div>
  );
}
