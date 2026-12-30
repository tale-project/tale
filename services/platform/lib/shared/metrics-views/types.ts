import type { MetricsGranularity } from '@tale/ui/metrics/metrics-range';

import type { MetricsFacet } from '../metrics-filter.ts';
import type { MetricsFormat } from '../metrics-format.ts';

/**
 * What a metrics page shows, worked out once and drawn twice: by the page, and
 * by the PDF report of the same days and filter. A card, a chart or a table is
 * described here with its texts and figures already written in the reader's
 * language, so the two can differ in how they draw and never in what they say.
 */

/** What the views need of a language. */
export interface MetricsWords {
  /** A text of the `metrics` topic. */
  t: (key: string, values?: Record<string, string | number>) => string;
  /** What another part of Tale calls something: a task's status, what a
   * guardrail did. */
  named: (kind: MetricsNamed, value: string) => string;
  format: MetricsFormat;
}

export type MetricsNamed = 'taskStatus' | 'guardrail' | 'guardrailEvent';

/** The names behind what the ledger books as slugs. */
export interface MetricsNames {
  provider: (slug: string) => string;
  runtime: (slug: string) => string;
}

/** A figure and the one of the days before. */
export interface MetricsChange {
  value: number | null;
  previous: number | null | undefined;
  /** Both are shares, 0 to 1: the change is in points. */
  share?: boolean;
  /** Which way is the good one. Without it the change is a fact: more
   * requests are neither good nor bad. */
  better?: 'more' | 'less';
  /** The earlier figure, written the way the card writes its own. */
  before?: string;
}

/** A card's change from the figure of the days before. */
export function changeFrom(
  value: number | null,
  previous: number | null | undefined,
  write: (value: number) => string,
  more: Pick<MetricsChange, 'share' | 'better'> = {},
): MetricsChange {
  return {
    value,
    previous,
    ...more,
    ...(previous === null || previous === undefined
      ? {}
      : { before: write(previous) }),
  };
}

/** One headline figure. */
export interface MetricsCard {
  id: string;
  label: string;
  value: string;
  /** What the figure is, for whoever wonders. */
  hint?: string;
  /** The figure that puts this one into context. */
  detail?: string;
  change?: MetricsChange;
}

/** A color by what it means; each medium has its own values for them. */
export type MetricsTone =
  | 'primary'
  | 'success'
  | 'failure'
  | 'warning'
  | 'neutral'
  | 'first'
  | 'second'
  | 'third'
  | 'fourth';

export interface MetricsSeries {
  key: string;
  label: string;
  tone: MetricsTone;
  /** Series that share one stand on each other. */
  stackId?: string;
}

export interface MetricsEmpty {
  title: string;
  description: string;
}

/** A bar: its first day, and a value per series; `null` leaves a gap. */
export type MetricsBar = { day: string } & Record<
  string,
  string | number | null
>;

/** One thing a page's chart can show. */
export interface MetricsChartView {
  value: string;
  label: string;
  series: readonly MetricsSeries[];
  /** The bars, oldest first. */
  bars: (granularity: MetricsGranularity) => MetricsBar[];
  /** A value in full, and as short as an axis needs it. */
  format: (value: number) => string;
  axis?: (value: number) => string;
  /** Bars unless it says otherwise: a level over time is an area, a value that
   * is no sum a line. */
  shape?: 'bars' | 'area' | 'line';
  /** Its values are whole numbers. */
  whole?: boolean;
  empty: MetricsEmpty;
}

export interface MetricsTableColumn {
  id: string;
  header: string;
  /** The room its longest value needs, in pixels. */
  width?: number;
  /** Whether it can be sorted by. */
  sorts: boolean;
}

export interface MetricsTableRow {
  id: string;
  name: string;
  /** A quieter second line: whose key it is, who serves the model. */
  detail?: string;
  /** What narrowing the page to the row sets its filter to. */
  narrows?: Partial<Record<MetricsFacet, string | undefined>>;
  /** The automation the row stands for, which has a page of its own. */
  automation?: string;
  /** Its part of the largest row, 0 to 1. */
  share?: number;
  /** One per column, in their order. */
  cells: readonly { text: string; sortBy: number | string }[];
}

/** One breakdown of a page's figures. */
export interface MetricsTableView {
  /** Which one it is, in the page's address. */
  value: string;
  label: string;
  nameHeader: string;
  columns: readonly MetricsTableColumn[];
  rows: readonly MetricsTableRow[];
  /** What the rows count, where that needs saying. */
  note?: string;
  empty: MetricsEmpty;
}

/** A column while its table is put together. */
export interface FigureColumn<Row> {
  id: string;
  header: string;
  width?: number;
  text: (row: Row) => string;
  /** What it sorts by; without it the column does not sort. */
  sortBy?: (row: Row) => number | string;
}

/** Put a table together: what a row is called, and a column per figure. */
export function tableView<Row>({
  rows,
  describe,
  weight,
  columns,
  ...table
}: Omit<MetricsTableView, 'columns' | 'rows'> & {
  rows: readonly Row[];
  describe: (row: Row) => Omit<MetricsTableRow, 'share' | 'cells'>;
  /** What the bar under a row's name compares. */
  weight?: (row: Row) => number;
  columns: readonly FigureColumn<Row>[];
}): MetricsTableView {
  const largest =
    weight === undefined ? 0 : Math.max(0, ...rows.map((row) => weight(row)));
  return {
    ...table,
    columns: columns.map(({ id, header, width, sortBy }) => ({
      id,
      header,
      sorts: sortBy !== undefined,
      ...(width === undefined ? {} : { width }),
    })),
    rows: rows.map((row) => ({
      ...describe(row),
      ...(weight === undefined
        ? {}
        : { share: largest === 0 ? 0 : weight(row) / largest }),
      cells: columns.map(({ text, sortBy }) => ({
        text: text(row),
        sortBy: sortBy?.(row) ?? 0,
      })),
    })),
  };
}

/** Whether a chart has nothing to draw. */
export function isEmptyChart(
  view: Pick<MetricsChartView, 'series'>,
  bars: readonly MetricsBar[],
): boolean {
  return bars.every((bar) => view.series.every(({ key }) => !bar[key]));
}

/** Whether the days before have a figure this one is a change from: a share
 * needs any, an amount one it can be a multiple of. */
export function isComparable({
  value,
  previous,
  share = false,
}: MetricsChange): boolean {
  if (value === null || previous === null || previous === undefined) {
    return false;
  }
  return share || previous !== 0 || value === 0;
}

/** Whether a filter narrows to one value of a facet: a table of the facet
 * would list that one, and those it happens to overlap with. */
export function narrowedToOne(
  filter: Partial<Record<MetricsFacet, readonly string[]>>,
  facet: MetricsFacet,
): boolean {
  return filter[facet]?.length === 1;
}
