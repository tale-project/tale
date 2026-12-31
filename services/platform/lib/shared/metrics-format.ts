import {
  bucketOf,
  dayStart,
  type MetricsGranularity,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';

import {
  formatCostCents,
  formatNumber,
  formatPercentShare,
} from '../utils/format/number.ts';

/**
 * How the metrics write their figures, in one language: the pages, the charts
 * and the PDF report say the same number the same way. Days are UTC days, so a
 * date is never shifted into the reader's zone.
 */
export interface MetricsFormat {
  /** `1,234,567`. */
  count(value: number): string;
  /** `1.2M`: an axis, or a figure with no room for its digits. */
  compact(value: number): string;
  /** Cents as dollars, a fraction of a cent legible. */
  cost(cents: number): string;
  /** `84.4%`, or an em dash for a share of nothing. */
  share(part: number, whole: number): string;
  /** A share that is worked out already, 0 to 1; an em dash for none. */
  rate(value: number | null): string;
  /** `2m 30s`, in the language's own units; an em dash for none. */
  duration(ms: number | null): string;
  /** `40h`: hours on an axis, never turned into days. */
  hours(value: number): string;
  /** `Dec 1 – 30, 2026`. */
  range(range: MetricsRange): string;
  /** `Dec 1, 2026`. */
  day(day: string): string;
  /** A bar's label under the axis: `Dec 1`, or `Dec 2026` for a month. */
  tick(day: string, granularity: MetricsGranularity): string;
  /** The days a bar holds: `Dec 21 – 27, 2026`, or `December 2026`. */
  bucket(day: string, granularity: MetricsGranularity): string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NONE = '—';

type DurationUnit = 'day' | 'hour' | 'minute' | 'second' | 'millisecond';

/**
 * What stands behind a number of days, hours, …. `Intl` knows these too, but
 * writes them differently from one engine to the next — `47 Min.` beside `33h`
 * — and a page and its report must say the same.
 */
const DURATION_UNITS: Record<
  'en' | 'de' | 'fr',
  Record<DurationUnit, string>
> = {
  en: { day: 'd', hour: 'h', minute: 'm', second: 's', millisecond: 'ms' },
  de: {
    day: '\u00a0T',
    hour: '\u00a0h',
    minute: '\u00a0min',
    second: '\u00a0s',
    millisecond: '\u00a0ms',
  },
  fr: {
    day: '\u00a0j',
    hour: '\u00a0h',
    minute: '\u00a0min',
    second: '\u00a0s',
    millisecond: '\u00a0ms',
  },
};

function durationUnits(locale: string): Record<DurationUnit, string> {
  if (locale.startsWith('de')) return DURATION_UNITS.de;
  return locale.startsWith('fr') ? DURATION_UNITS.fr : DURATION_UNITS.en;
}

/** The two largest units a duration has, the larger one first. */
function durationParts(ms: number): [number, DurationUnit][] {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return [[Math.round(ms), 'millisecond']];
  if (seconds < 60) return [[seconds, 'second']];
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return [
      [minutes, 'minute'],
      [seconds % 60, 'second'],
    ];
  }
  const hours = Math.floor(Math.round(seconds / 60) / 60);
  if (hours < 48) {
    return [
      [hours, 'hour'],
      [Math.round(seconds / 60) % 60, 'minute'],
    ];
  }
  const inHours = Math.round(seconds / 3600);
  return [
    [Math.floor(inHours / 24), 'day'],
    [inHours % 24, 'hour'],
  ];
}

function createFormat(locale: string): MetricsFormat {
  const dates = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' });
  const medium = dates({ day: 'numeric', month: 'short', year: 'numeric' });
  const short = dates({ day: 'numeric', month: 'short' });
  const monthShort = dates({ month: 'short', year: 'numeric' });
  const monthLong = dates({ month: 'long', year: 'numeric' });
  const between = (from: number, to: number) => medium.formatRange(from, to);
  const units = durationUnits(locale);
  return {
    count: (value) => formatNumber(value, locale, { maximumFractionDigits: 0 }),
    compact: (value) =>
      formatNumber(value, locale, {
        notation: 'compact',
        maximumFractionDigits: 1,
      }),
    cost: (cents) => formatCostCents(cents, 'USD', locale),
    share: (part, whole) => formatPercentShare(part, whole, locale),
    rate: (value) =>
      value === null ? NONE : formatPercentShare(value, 1, locale),
    duration: (ms) =>
      ms === null
        ? NONE
        : durationParts(ms)
            .filter(([value], index) => index === 0 || value > 0)
            .map(
              ([value, unit]) => `${formatNumber(value, locale)}${units[unit]}`,
            )
            .join(' '),
    hours: (value) =>
      `${formatNumber(value, locale, { maximumFractionDigits: 1 })}${units.hour}`,
    range: ({ from, to }) => between(dayStart(from), dayStart(to)),
    day: (day) => medium.format(dayStart(day)),
    tick: (day, granularity) =>
      (granularity === 'month' ? monthShort : short).format(dayStart(day)),
    bucket: (day, granularity) => {
      if (granularity === 'day') return medium.format(dayStart(day));
      if (granularity === 'month') return monthLong.format(dayStart(day));
      const monday = dayStart(bucketOf(day, 'week'));
      return between(monday, monday + 6 * DAY_MS);
    },
  };
}

const formats = new Map<string, MetricsFormat>();

/** The format of a language: made once, since `Intl` is slow to set up. */
export function metricsFormat(locale: string): MetricsFormat {
  let format = formats.get(locale);
  if (format === undefined) {
    format = createFormat(locale);
    formats.set(locale, format);
  }
  return format;
}
