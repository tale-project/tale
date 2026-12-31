'use client';

import {
  CHART_AXIS_PROPS,
  CHART_GRID_PROPS,
  CHART_LINE_CURSOR,
} from '@tale/ui/chart-theme';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { ChartTooltip } from './chart-tooltip';
import type { ChartRow, ChartSeries } from './types';
import { useChartAnimation } from './use-chart-animation';

interface TrendAreaChartProps {
  data: ChartRow[];
  series: readonly ChartSeries[];
  xKey: string;
  xTickFormatter?: (value: string) => string;
  yTickFormatter?: (value: number) => string;
  /** Format series values in the tooltip. */
  valueFormatter?: (value: number) => string;
  /** The tooltip's heading for an X value; the value itself without it. */
  xLabelFormatter?: (value: string) => string;
  allowDecimals?: boolean;
}

/**
 * Generic stacked area trend (e.g. cumulative flow). Chart BODY only — wrap in
 * `<ChartCard>` for chrome. Series with the same `stackId` (default `'stack'`)
 * stack into bands. Fills its parent.
 */
export function TrendAreaChart({
  data,
  series,
  xKey,
  xTickFormatter,
  yTickFormatter,
  valueFormatter,
  xLabelFormatter,
  allowDecimals = false,
}: TrendAreaChartProps) {
  const animate = useChartAnimation();
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid {...CHART_GRID_PROPS} />
        <XAxis
          dataKey={xKey}
          tickMargin={8}
          tickFormatter={xTickFormatter}
          {...CHART_AXIS_PROPS}
        />
        <YAxis
          // As wide as its labels: a fixed one cuts off an amount of money.
          width="auto"
          allowDecimals={allowDecimals}
          tickFormatter={yTickFormatter}
          {...CHART_AXIS_PROPS}
        />
        <Tooltip
          cursor={CHART_LINE_CURSOR}
          content={({ active, label, payload }) => (
            <ChartTooltip
              active={active}
              label={label}
              payload={payload}
              series={series}
              stacked
              xLabelFormatter={xLabelFormatter}
              valueFormatter={valueFormatter}
            />
          )}
        />
        {series.map((s) => (
          <Area
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.label}
            stackId={s.stackId ?? 'stack'}
            stroke={s.color}
            fill={s.color}
            fillOpacity={0.18}
            strokeWidth={1.5}
            isAnimationActive={animate}
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  );
}
