'use client';

import { ChartCard } from '@tale/ui/chart-card';
import { ChartLegend } from '@tale/ui/chart-legend';
import { CHART_COLORS, getChartSeriesColor } from '@tale/ui/chart-theme';
import {
  seriesToLegend,
  TrendAreaChart,
  TrendBarChart,
  TrendLineChart,
} from '@tale/ui/metrics/charts';
import {
  granularityOf,
  rangeDays,
  type MetricsGranularity,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import { MetricsSwitch } from '@tale/ui/metrics/metrics-switch';
import { useResizeObserver } from '@tale/ui/use-resize-observer';
import { useState } from 'react';

import { useT } from '@/lib/i18n/client';
import {
  isEmptyChart,
  type MetricsChartView,
  type MetricsSeries,
  type MetricsTone,
} from '@/lib/shared/metrics-views/types';

import { useMetricsFormat } from '../hooks/use-metrics-format';
import type { MetricsSearch } from '../metrics-search';

/** The app's colors for what a series means; both themes have their own. */
const COLORS: Record<MetricsTone, string> = {
  ...CHART_COLORS,
  first: getChartSeriesColor(0),
  second: getChartSeriesColor(1),
  third: getChartSeriesColor(2),
  fourth: getChartSeriesColor(3),
};

interface MetricsChartProps {
  title: string;
  range: MetricsRange;
  views: readonly [MetricsChartView, ...MetricsChartView[]];
  search: MetricsSearch;
  onSearch: (patch: Partial<MetricsSearch>) => void;
}

/** The bar widths a range has a use for: no month in a week, no year of days. */
function barsFor(range: MetricsRange): MetricsGranularity[] {
  const days = rangeDays(range);
  return (['day', 'week', 'month'] as const).filter((bars) =>
    bars === 'day' ? days <= 120 : days >= (bars === 'week' ? 14 : 60),
  );
}

/** The narrowest a bar still reads as one, its gap included. */
const BAR_WIDTH = 8;

/** Whether bars that stand side by side have room to: thirty days of two bars
 * each are hairlines on a phone. */
function barsFit(
  series: readonly MetricsSeries[],
  rows: number,
  width: number,
): boolean {
  const beside = new Set(series.map(({ key, stackId }) => stackId ?? key)).size;
  return beside === 1 || width >= rows * beside * BAR_WIDTH;
}

/**
 * The one chart of a metrics page. What it shows is switched in its own head,
 * and so is how many days a bar holds; both are in the address. The same bars
 * stand in a table that only assistive technology reads, so no figure is in
 * the picture alone.
 */
export function MetricsChart({
  title,
  range,
  views,
  search,
  onSearch,
}: MetricsChartProps) {
  const { t } = useT('metrics');
  const format = useMetricsFormat();
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  useResizeObserver(frame, (entry) =>
    setWidth(Math.round(entry.contentRect.width)),
  );
  const view = views.find((entry) => entry.value === search.show) ?? views[0];
  const widths = barsFor(range);
  const bars =
    widths.find((entry) => entry === search.bars) ?? granularityOf(range);
  const rows = view.bars(bars);
  const isEmpty = isEmptyChart(view, rows);
  const series = view.series.map(({ tone, ...entry }) => ({
    ...entry,
    color: COLORS[tone],
  }));
  // Where they have no room as bars, the same figures are lines.
  const shape =
    view.shape ??
    (width === null || barsFit(view.series, rows.length, width)
      ? 'bars'
      : 'line');
  const Chart =
    shape === 'area'
      ? TrendAreaChart
      : shape === 'line'
        ? TrendLineChart
        : TrendBarChart;

  return (
    <section ref={setFrame} className="@container flex flex-col gap-3">
      <div className="flex flex-col gap-2 @xl:flex-row @xl:flex-wrap @xl:items-center @xl:justify-between">
        <h3 className="text-foreground text-base font-semibold">{title}</h3>
        <div className="flex items-center gap-2">
          {views.length > 1 && (
            <MetricsSwitch
              label={t('chart.shows')}
              value={view.value}
              options={views.map(({ value, label }) => ({ value, label }))}
              onValueChange={(value) =>
                onSearch({
                  show: value === views[0].value ? undefined : value,
                })
              }
            />
          )}
          {widths.length > 1 && (
            <MetricsSwitch
              label={t('chart.bars.label')}
              value={bars}
              options={widths.map((value) => ({
                value,
                label: t(`chart.bars.${value}`),
              }))}
              onValueChange={(value) =>
                onSearch({
                  bars: value === granularityOf(range) ? undefined : value,
                })
              }
            />
          )}
        </div>
      </div>
      <ChartCard
        className="p-4 @xl:p-5"
        isEmpty={isEmpty}
        emptyTitle={view.empty.title}
        emptyDescription={view.empty.description}
        legend={
          series.length > 1 ? (
            <ChartLegend items={seriesToLegend(series)} />
          ) : undefined
        }
      >
        <Chart
          data={rows}
          series={series}
          xKey="day"
          xTickFormatter={(day) => format.tick(day, bars)}
          xLabelFormatter={(day) => format.bucket(day, bars)}
          yTickFormatter={view.axis ?? ((value) => format.compact(value))}
          valueFormatter={view.format}
          allowDecimals={view.whole !== true}
        />
      </ChartCard>
      {!isEmpty && (
        <table className="sr-only">
          <caption>{`${title}: ${view.label}`}</caption>
          <thead>
            <tr>
              <th scope="col">{t(`chart.bars.${bars}`)}</th>
              {series.map(({ key, label }) => (
                <th key={key} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.day}>
                <th scope="row">{format.bucket(row.day, bars)}</th>
                {series.map(({ key }) => {
                  const value = row[key];
                  return (
                    <td key={key}>
                      {typeof value === 'number' ? view.format(value) : '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
