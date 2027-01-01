'use client';

import { useT } from '@tale/ui/i18n/client';
import type { TooltipContentProps } from 'recharts';

import type { ChartSeries } from './types';

interface ChartTooltipProps extends Partial<
  Pick<TooltipContentProps<number, string>, 'active' | 'label' | 'payload'>
> {
  series: readonly ChartSeries[];
  /** The series are parts of one whole, so their sum is worth a line. */
  stacked?: boolean;
  xLabelFormatter?: (value: string) => string;
  valueFormatter?: (value: number) => string;
}

/**
 * What a chart says about the point under the pointer: which days, and every
 * series with its value, in the legend's order and colors. The words keep the
 * text color — a gray or yellow series would not be legible in its own.
 */
export function ChartTooltip({
  active,
  label,
  payload,
  series,
  stacked = false,
  xLabelFormatter,
  valueFormatter = String,
}: ChartTooltipProps) {
  const { t } = useT('metrics');
  if (active !== true || payload === undefined || payload.length === 0) {
    return null;
  }
  const valueOf = (key: string): number | null => {
    const value = payload.find((entry) => entry.dataKey === key)?.value;
    return typeof value === 'number' ? value : null;
  };
  const total = series.reduce((sum, { key }) => sum + (valueOf(key) ?? 0), 0);
  return (
    <div className="bg-popover text-popover-foreground border-border rounded-md border px-3 py-2 text-xs shadow-md">
      <p className="font-medium">
        {typeof label === 'string' && xLabelFormatter !== undefined
          ? xLabelFormatter(label)
          : label}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_auto] gap-x-4 gap-y-1">
        {series.map(({ key, label: name, color }) => {
          const value = valueOf(key);
          return (
            <div key={key} className="contents">
              <dt className="flex items-center gap-1.5">
                <span
                  className="size-2 shrink-0 rounded-[2px]"
                  style={{ background: color }}
                  aria-hidden="true"
                />
                {name}
              </dt>
              <dd className="text-right tabular-nums">
                {value === null ? '—' : valueFormatter(value)}
              </dd>
            </div>
          );
        })}
        {stacked && series.length > 1 && (
          <div className="contents font-medium">
            <dt>{t('chart.total')}</dt>
            <dd className="text-right tabular-nums">{valueFormatter(total)}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}
