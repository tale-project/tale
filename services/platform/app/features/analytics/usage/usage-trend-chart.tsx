'use client';

import { ChartCard } from '@tale/ui/chart-card';
import { ChartLegend } from '@tale/ui/chart-legend';
import { CHART_COLORS } from '@tale/ui/chart-theme';
import {
  seriesToLegend,
  TrendBarChart,
  type ChartSeries,
} from '@tale/ui/metrics/charts';
import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import { BarChart3 } from 'lucide-react';

import { useFormatNumber } from '@/app/hooks/use-format-number';
import { useT } from '@/lib/i18n/client';
import type { UsageSeriesPoint } from '@/lib/shared/usage-metrics';

export type UsageMetric = 'requests' | 'tokens' | 'cost';
export type UsageGranularity = 'daily' | 'weekly' | 'monthly';

interface UsageTrendChartProps {
  series: UsageSeriesPoint[];
  metric: UsageMetric;
  granularity: UsageGranularity;
}

/** Short axis label: monthly keeps `YYYY-MM`, weekly/daily drop the year. */
function shortLabel(periodKey: string, granularity: UsageGranularity): string {
  if (granularity === 'monthly') {
    return periodKey;
  }
  if (granularity === 'weekly') {
    return periodKey.slice(5);
  }
  return periodKey.slice(5);
}

export function UsageTrendChart({
  series,
  metric,
  granularity,
}: UsageTrendChartProps) {
  const { t } = useT('analytics');
  const { formatNumber, formatCostCents } = useFormatNumber();

  const data = series.map((p) => ({
    ...p,
    // The two parts of the input cost different prices, so they are two bars.
    newInputTokens: p.inputTokens - p.cachedInputTokens,
    label: shortLabel(p.periodKey, granularity),
  }));

  // An empty range (or a period with no activity for the active metric) would
  // otherwise render a bare, lopsided axis frame. Detect "nothing to plot" and
  // show an empty state instead.
  const hasData = (() => {
    if (metric === 'cost')
      return series.some((p) => p.costCents > 0 || p.listCostCents > 0);
    if (metric === 'requests') return series.some((p) => p.requests > 0);
    return series.some((p) => p.inputTokens > 0 || p.outputTokens > 0);
  })();

  const chartSeries: ChartSeries[] =
    metric === 'tokens'
      ? [
          {
            key: 'newInputTokens',
            label: t('usage.chart.newInputTokens'),
            color: CHART_COLORS.primary,
            stackId: 'tokens',
          },
          {
            key: 'cachedInputTokens',
            label: t('usage.chart.cachedInputTokens'),
            color: CHART_COLORS.neutral,
            stackId: 'tokens',
          },
          {
            key: 'outputTokens',
            label: t('usage.chart.outputTokens'),
            color: CHART_COLORS.success,
            stackId: 'tokens',
          },
        ]
      : metric === 'requests'
        ? [
            {
              key: 'requests',
              label: t('usage.metric.requests'),
              color: CHART_COLORS.primary,
            },
          ]
        : [
            {
              key: 'costCents',
              label: t('usage.metric.cost'),
              color: CHART_COLORS.warning,
            },
            {
              key: 'listCostCents',
              label: t('usage.cards.listCost'),
              color: CHART_COLORS.primary,
            },
          ];

  const formatYTick = (value: number): string =>
    metric === 'cost'
      ? formatCostCents(value)
      : formatNumber(value, { notation: 'compact', maximumFractionDigits: 1 });

  const valueFormatter = (value: number): string => {
    if (metric === 'cost') return formatCostCents(value);
    return formatNumber(value);
  };

  // Same anatomy as Top Voice Models / Per-User Usage: section title outside
  // the bordered frame, card chrome without an inner title or different fill.
  return (
    <MetricsSection title={t(`usage.metric.${metric}`)}>
      <ChartCard
        isEmpty={!hasData}
        emptyIcon={BarChart3}
        emptyTitle={t('usage.empty.title')}
        emptyDescription={t('usage.empty.description')}
        legend={
          chartSeries.length > 1 ? (
            <ChartLegend items={seriesToLegend(chartSeries)} />
          ) : undefined
        }
      >
        <TrendBarChart
          data={data}
          series={chartSeries}
          xKey="label"
          yTickFormatter={formatYTick}
          valueFormatter={valueFormatter}
        />
      </ChartCard>
    </MetricsSection>
  );
}
