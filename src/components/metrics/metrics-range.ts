import { z } from 'zod';

/**
 * The reporting range every metrics surface shares: whole UTC days, both ends
 * included, written `2026-12-01`. The page, its link, the API and the PDF
 * report resolve it here, so one choice names the same days in all of them.
 *
 * Pure module — no React, no clock of its own (`today` is an argument) — so the
 * server reads it too.
 */
export interface MetricsRange {
  from: string;
  to: string;
}

/**
 * The ready-made ranges. `30d` reaches thirty days back, today included;
 * `month` and `year` run to today, `last-month` is a whole one. No name is a
 * bare number: the router would write it into a link in quotes (`%2230%22`).
 */
export const METRICS_PRESETS = [
  'today',
  '7d',
  '30d',
  '90d',
  'month',
  'last-month',
  'year',
  '365d',
] as const;

export type MetricsPreset = (typeof METRICS_PRESETS)[number];

export const DEFAULT_METRICS_PRESET: MetricsPreset = '30d';

/** The most days one range may hold: a year, a leap day included. */
export const MAX_METRICS_RANGE_DAYS = 366;

/**
 * What a link carries: a preset, which stays relative ("last month" opened in
 * February means January), or two days, which stay put.
 */
export interface MetricsRangeSelection {
  period?: MetricsPreset | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day a moment falls on. */
export function utcDay(at: number | Date): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** When a day starts, in milliseconds. */
export function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: string, days: number): string {
  return utcDay(dayStart(day) + days * DAY_MS);
}

/** A day the calendar has: `2026-02-30` is none. */
export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = dayStart(value);
  return !Number.isNaN(at) && utcDay(at) === value;
}

/** How many days a range holds. */
export function rangeDays({ from, to }: MetricsRange): number {
  return Math.round((dayStart(to) - dayStart(from)) / DAY_MS) + 1;
}

/** Every day of a range, oldest first. */
export function daysOf(range: MetricsRange): string[] {
  return Array.from({ length: rangeDays(range) }, (_, index) =>
    addDays(range.from, index),
  );
}

/** A range somebody may ask for: two real days in order, a year at most. */
export function isMetricsRange(range: MetricsRange): boolean {
  if (!isDay(range.from) || !isDay(range.to)) return false;
  const days = rangeDays(range);
  return days >= 1 && days <= MAX_METRICS_RANGE_DAYS;
}

/** The days a preset names on a given day. */
export function rangeOfPreset(
  preset: MetricsPreset,
  today: string,
): MetricsRange {
  const month = `${today.slice(0, 7)}-01`;
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'month') return { from: month, to: today };
  if (preset === 'last-month') {
    const to = addDays(month, -1);
    return { from: `${to.slice(0, 7)}-01`, to };
  }
  if (preset === 'year') {
    return { from: `${today.slice(0, 4)}-01-01`, to: today };
  }
  return { from: addDays(today, 1 - Number.parseInt(preset, 10)), to: today };
}

/** A selection's days: its own two, else its preset's, else the default's. */
export function resolveMetricsRange(
  { period, from, to }: MetricsRangeSelection,
  today: string,
): MetricsRange {
  if (from !== undefined && to !== undefined && isMetricsRange({ from, to })) {
    return { from, to };
  }
  return rangeOfPreset(period ?? DEFAULT_METRICS_PRESET, today);
}

/**
 * The part of a range that has happened. A report on a running month may be
 * asked for by its last day, and is about the days up to today — compared with
 * as many days before, not with a whole month. One that lies ahead is its
 * first day.
 */
export function elapsedRange(range: MetricsRange, today: string): MetricsRange {
  if (range.to <= today) return range;
  return { from: range.from, to: range.from > today ? range.from : today };
}

/** As many days again, right before: what a range's figures compare with. */
export function previousRange(range: MetricsRange): MetricsRange {
  return {
    from: addDays(range.from, -rangeDays(range)),
    to: addDays(range.from, -1),
  };
}

/** The bars of a chart. A week starts on Monday. */
export type MetricsGranularity = 'day' | 'week' | 'month';

/** The bars a range reads best in: about ten to forty-five of them. */
export function granularityOf(range: MetricsRange): MetricsGranularity {
  const days = rangeDays(range);
  if (days <= 45) return 'day';
  return days <= 190 ? 'week' : 'month';
}

/** The bar a day belongs to, named by the first day that bar can hold. */
export function bucketOf(day: string, granularity: MetricsGranularity): string {
  if (granularity === 'day') return day;
  if (granularity === 'month') return `${day.slice(0, 7)}-01`;
  const weekday = (new Date(dayStart(day)).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
}

/**
 * Daily points added up into a chart's bars, in order. Every field but the day
 * is a figure that adds up; a rate has to be worked out afterwards.
 */
export function bucketPoints<Point extends { day: string }>(
  points: readonly Point[],
  granularity: MetricsGranularity,
): Point[] {
  if (granularity === 'day') return [...points];
  const buckets = new Map<string, Point>();
  for (const point of points) {
    const day = bucketOf(point.day, granularity);
    const bucket = buckets.get(day);
    if (bucket === undefined) {
      buckets.set(day, { ...point, day });
      continue;
    }
    for (const [name, value] of Object.entries(point)) {
      const sum: unknown = Reflect.get(bucket, name);
      if (typeof value === 'number' && typeof sum === 'number') {
        Reflect.set(bucket, name, sum + value);
      }
    }
  }
  return [...buckets.values()];
}

const rangeFormats = new Map<string, Intl.DateTimeFormat>();

/** `Dec 1 – 30, 2026`, the way the language writes it. The days are UTC days,
 * whatever zone the reader is in. */
export function formatMetricsRange(
  { from, to }: MetricsRange,
  locale: string,
): string {
  let format = rangeFormats.get(locale);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    rangeFormats.set(locale, format);
  }
  return format.formatRange(dayStart(from), dayStart(to));
}

/** What earlier links named otherwise: a bare number of days, and all time. */
const RENAMED_PRESETS: Record<string, MetricsPreset> = {
  '1': 'today',
  '7': '7d',
  '30': '30d',
  '90': '90d',
  all: '365d',
};

const presetParam = z.coerce
  .string()
  .transform((value) => RENAMED_PRESETS[value] ?? value)
  .pipe(z.enum(METRICS_PRESETS));

const dayParam = z.string().refine(isDay);

/**
 * The range in a page's address. The router reads a bare `?period=90` as the
 * number 90, which a plain string enum refuses — a link somebody shared would
 * open the error page. So a value is read as text first, and one that names no
 * range is left out: the page then shows its default.
 */
export const metricsRangeSearchSchema = z.object({
  period: presetParam.optional().catch(undefined),
  from: dayParam.optional().catch(undefined),
  to: dayParam.optional().catch(undefined),
});
