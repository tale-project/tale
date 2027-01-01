'use client';

import { Button } from '@tale/ui/button';
import { cn } from '@tale/ui/cn';
import { useT } from '@tale/ui/i18n/client';
import { useLocale } from '@tale/ui/i18n/locale-provider';
import { lazyComponent } from '@tale/ui/lazy-component';
import { Popover } from '@tale/ui/popover';
import { Text } from '@tale/ui/text';
import { CalendarDays, Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';

import type { DateRangeCalendarProps } from '../forms/date-range-calendar';
import {
  DEFAULT_METRICS_PRESET,
  formatMetricsRange,
  MAX_METRICS_RANGE_DAYS,
  METRICS_PRESETS,
  resolveMetricsRange,
  type MetricsPreset,
  type MetricsRangeSelection,
} from './metrics-range';

// The calendar brings its engine along, which a page needs only once somebody
// opens the panel.
const DateRangeCalendar = lazyComponent<DateRangeCalendarProps>(
  () =>
    import('../forms/date-range-calendar').then((mod) => ({
      default: mod.DateRangeCalendar,
    })),
  { loading: () => <div className="h-[17.5rem] w-60" aria-hidden="true" /> },
);

/** A preset's name under `metrics.range.presets`. */
const PRESET_KEYS: Record<MetricsPreset, string> = {
  today: 'today',
  '7d': 'last7Days',
  '30d': 'last30Days',
  '90d': 'last90Days',
  month: 'thisMonth',
  'last-month': 'lastMonth',
  year: 'thisYear',
  '365d': 'last12Months',
};

interface MetricsRangePickerProps {
  selection: MetricsRangeSelection;
  /** Today, as a UTC day: where the presets reach to, and the last day there
   * is to choose. */
  today: string;
  onChange: (selection: MetricsRangeSelection) => void;
  className?: string;
}

/** A UTC day as the same day in the calendar, which thinks in the reader's
 * zone — and back: the day is meant, never a moment in it. */
function toCalendar(day: string): Date {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date);
}

function fromCalendar(date: Date): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

/**
 * The one control for the days a metrics page is about: the ready-made ranges
 * in a list, and a calendar beside it for any other. Its button always says
 * which one the page shows. A ready-made range is reported by name, so a link
 * keeps meaning "last month"; two chosen days are reported as those days.
 */
export function MetricsRangePicker({
  selection,
  today,
  onChange,
  className,
}: MetricsRangePickerProps) {
  const { t } = useT('metrics');
  const { locale } = useLocale();
  const [open, setOpen] = useState(false);

  const range = resolveMetricsRange(selection, today);
  const chosen =
    selection.from !== undefined &&
    selection.from === range.from &&
    selection.to === range.to;
  const preset = chosen ? null : (selection.period ?? DEFAULT_METRICS_PRESET);
  const days = formatMetricsRange(range, locale);
  const label =
    preset === null ? days : t(`range.presets.${PRESET_KEYS[preset]}`);

  const choose = (next: MetricsRangeSelection) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      aria-label={t('range.label')}
      contentClassName="max-w-[calc(100vw-1rem)] p-0"
      trigger={
        <Button
          variant="secondary"
          className={cn(
            'hover:bg-muted h-9 min-w-0 justify-between gap-2',
            className,
          )}
          aria-label={
            preset === null
              ? `${t('range.label')}: ${days}`
              : `${t('range.label')}: ${label}, ${days}`
          }
        >
          <CalendarDays
            className="text-muted-foreground size-4 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown
            className="text-muted-foreground size-4 shrink-0"
            aria-hidden="true"
          />
        </Button>
      }
    >
      <div className="flex flex-col sm:flex-row">
        <div
          role="group"
          aria-label={t('range.presetsLabel')}
          className="border-border grid grid-cols-2 gap-0.5 border-b p-2 sm:flex sm:w-44 sm:flex-col sm:border-r sm:border-b-0"
        >
          {METRICS_PRESETS.map((option) => {
            const selected = option === preset;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={selected}
                onClick={() => choose({ period: option })}
                className={cn(
                  'hover:bg-muted focus-visible:ring-ring flex min-h-8 items-center justify-between gap-2 rounded-md px-2 text-left text-sm focus-visible:ring-2 focus-visible:outline-none',
                  selected && 'bg-muted font-medium',
                )}
              >
                {t(`range.presets.${PRESET_KEYS[option]}`)}
                {selected && (
                  <Check className="size-4 shrink-0" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
        <div className="flex flex-col items-center gap-2 p-3">
          <Text as="p" variant="label" className="self-start text-sm">
            {t('range.custom')}
          </Text>
          <DateRangeCalendar
            from={toCalendar(range.from)}
            to={toCalendar(range.to)}
            maxDate={toCalendar(today)}
            maxDays={MAX_METRICS_RANGE_DAYS}
            onChange={(next) =>
              choose({
                from: fromCalendar(next.from),
                to: fromCalendar(next.to),
              })
            }
          />
          <Text as="p" variant="muted" className="max-w-60 text-xs">
            {t('range.hint')}
          </Text>
        </div>
      </div>
    </Popover>
  );
}
