import type { MetricsGranularity } from '@tale/ui/metrics/metrics-range';

import {
  isEmptyChart,
  type MetricsBar,
  type MetricsChartView,
  type MetricsSeries,
  type MetricsTone,
  type MetricsWords,
} from '../../../../lib/shared/metrics-views/types.ts';
import { COLUMN, INK, type Sheet, type TextStyle } from './sheet.ts';

/**
 * The app's chart colors on paper: the light theme's, as the stylesheet
 * (`packages/ui/src/globals.css`) has them.
 */
export const TONES: Record<MetricsTone, string> = {
  success: '#24a374',
  failure: '#dc2828',
  warning: '#f59f0a',
  neutral: '#95959d',
  primary: '#3c83f6',
  first: '#e76e50',
  second: '#2a9d90',
  third: '#274754',
  fourth: '#e8c468',
};

const TITLE: TextStyle = { size: 10, weight: 'strong' };
const SMALL: TextStyle = { size: 7, color: INK.muted };
const AXIS: TextStyle = { ...SMALL, tabular: true };
const TOTAL: TextStyle = { size: 7, weight: 'strong', tabular: true };
const HEIGHT = 118;
const LABEL_GAP = 8;
const TICKS = 4;

/** Round steps an axis climbs in, the last one not below `largest`. */
export function axisSteps(largest: number, whole: boolean): number[] {
  if (largest <= 0) return [0, 1];
  const rough = largest / TICKS;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const factor =
    [1, 2, 2.5, 5, 10].find((entry) => entry * magnitude >= rough) ?? 10;
  const step = whole
    ? Math.max(1, Math.ceil(factor * magnitude))
    : factor * magnitude;
  const steps: number[] = [];
  for (let index = 0; index === 0 || (index - 1) * step < largest; index += 1) {
    steps.push(index * step);
  }
  return steps;
}

/** The series that stand on each other, and those that stand beside. */
function stacksOf(series: readonly MetricsSeries[]): MetricsSeries[][] {
  const stacks = new Map<string, MetricsSeries[]>();
  for (const entry of series) {
    const id = entry.stackId ?? entry.key;
    stacks.set(id, [...(stacks.get(id) ?? []), entry]);
  }
  return [...stacks.values()];
}

function valueOf(bar: MetricsBar, key: string): number | null {
  const value = bar[key];
  return typeof value === 'number' ? value : null;
}

/** What each series comes to: its sum, or its newest value where adding up
 * makes no sense. On paper there is no pointer to ask a bar with, so the
 * legend says it, and so does the text in place of the picture. */
function totalsOf(
  view: MetricsChartView,
  bars: readonly MetricsBar[],
): (MetricsSeries & { total: string })[] {
  const adds = view.shape === undefined || view.shape === 'bars';
  return view.series.map((entry) => {
    const values = bars.flatMap((bar) => valueOf(bar, entry.key) ?? []);
    return {
      ...entry,
      total: view.format(
        adds
          ? values.reduce((sum, value) => sum + value, 0)
          : (values.at(-1) ?? 0),
      ),
    };
  });
}

/** One of a page's charts, drawn as lines and areas of the document: sharp at
 * any size, and a few hundred bytes. */
export function drawChart(
  sheet: Sheet,
  title: string,
  view: MetricsChartView,
  granularity: MetricsGranularity,
  words: MetricsWords,
): void {
  const bars = view.bars(granularity);
  const isEmpty = isEmptyChart(view, bars);
  sheet.reserve(isEmpty ? 40 : HEIGHT + 52);
  const top = sheet.y;
  sheet.tag('H3', () => sheet.write(title, COLUMN.left, top, TITLE));
  sheet.y += 17;
  if (isEmpty) {
    sheet.paragraph(view.empty.description, SMALL, { after: 14 });
    return;
  }

  const stacks = stacksOf(view.series);
  const heightOf = (bar: MetricsBar) =>
    Math.max(
      0,
      ...stacks.map((stack) =>
        stack.reduce((sum, { key }) => sum + (valueOf(bar, key) ?? 0), 0),
      ),
    );
  const steps = axisSteps(Math.max(...bars.map(heightOf)), view.whole === true);
  const ceiling = steps.at(-1) ?? 1;
  const axis = view.axis ?? ((value: number) => words.format.compact(value));
  const axisWidth = Math.max(
    ...steps.map((step) => sheet.width(axis(step), AXIS)),
  );
  const left = COLUMN.left + axisWidth + 7;
  const width = COLUMN.right - left;
  const base = sheet.y + HEIGHT;
  const slot = width / bars.length;
  const heightFor = (value: number) => (value / ceiling) * (HEIGHT - 6);
  const { doc } = sheet;

  const drawBars = () => {
    const gap = Math.min(6, slot * 0.22);
    const beside = (slot - gap) / stacks.length;
    bars.forEach((bar, index) => {
      stacks.forEach((stack, at) => {
        const x = left + index * slot + gap / 2 + at * beside;
        let y = base;
        for (const { key, tone } of stack) {
          const height = heightFor(valueOf(bar, key) ?? 0);
          if (height <= 0) continue;
          y -= height;
          doc
            .rect(
              x,
              y,
              Math.max(0.6, beside - (stacks.length > 1 ? 0.6 : 0)),
              height,
            )
            .fill(TONES[tone]);
        }
      });
    });
  };
  /** Through the middle of every slot that has a value. */
  const points = (key: string, below: readonly MetricsSeries[]) =>
    bars.flatMap((bar, index) => {
      const value = valueOf(bar, key);
      if (value === null) return [];
      const under = below.reduce(
        (sum, entry) => sum + (valueOf(bar, entry.key) ?? 0),
        0,
      );
      return [
        {
          x: left + (index + 0.5) * slot,
          y: base - heightFor(value + under),
          floor: base - heightFor(under),
        },
      ];
    });
  const drawLines = (filled: boolean) => {
    view.series.forEach(({ key, tone }, at) => {
      const line = points(key, filled ? view.series.slice(0, at) : []);
      const [first] = line;
      if (first === undefined) return;
      if (filled) {
        doc.moveTo(first.x, first.floor);
        for (const { x, y } of line) doc.lineTo(x, y);
        for (const { x, floor } of line.toReversed()) doc.lineTo(x, floor);
        doc.closePath().fillOpacity(0.25).fill(TONES[tone]).fillOpacity(1);
      }
      doc.moveTo(first.x, first.y);
      for (const { x, y } of line.slice(1)) doc.lineTo(x, y);
      doc.lineWidth(1.2).lineJoin('round').strokeColor(TONES[tone]).stroke();
      // One point alone is no line.
      if (line.length === 1)
        doc.circle(first.x, first.y, 1.8).fill(TONES[tone]);
    });
  };

  const legendY = base + 17;
  const totals = totalsOf(view, bars);
  sheet.tag(
    'Figure',
    () => {
      for (const step of steps) {
        const y = base - heightFor(step);
        doc
          .moveTo(left, y)
          .lineTo(COLUMN.right, y)
          .lineWidth(0.4)
          .strokeColor(INK.line)
          .stroke();
        sheet.write(axis(step), left - 6, y - 4.4, AXIS, 'right');
      }
      if (view.shape === 'line' || view.shape === 'area') {
        drawLines(view.shape === 'area');
      } else {
        drawBars();
      }
      // As many labels as stand beside each other without touching, counted
      // from the newest, whose label is always there.
      const labels = bars.map((bar) => words.format.tick(bar.day, granularity));
      const widths = labels.map((label) => sheet.width(label, SMALL));
      const every = Math.max(
        1,
        Math.ceil((Math.max(...widths) + LABEL_GAP) / slot),
      );
      let taken = Number.POSITIVE_INFINITY;
      for (let index = labels.length - 1; index >= 0; index -= every) {
        const half = (widths[index] ?? 0) / 2;
        const x = Math.min(
          COLUMN.right - half,
          Math.max(left + half, left + (index + 0.5) * slot),
        );
        // The first and the last label keep to the picture's edge, which may
        // bring them too near the one beside them.
        if (x + half + LABEL_GAP / 2 > taken) continue;
        sheet.write(labels[index] ?? '', x, base + 4, SMALL, 'center');
        taken = x - half;
      }
      if (view.series.length > 1) {
        let x = left;
        for (const { label, tone, total } of totals) {
          doc.rect(x, legendY + 1.6, 5.5, 5.5).fill(TONES[tone]);
          sheet.write(label, x + 9, legendY, SMALL);
          x += 9 + sheet.width(label, SMALL) + 3;
          sheet.write(total, x, legendY, TOTAL);
          x += sheet.width(total, TOTAL) + 14;
        }
      }
    },
    {
      alt: `${title}: ${totals.map(({ label, total }) => `${label} ${total}`).join(', ')}`,
      bbox: [COLUMN.left, sheet.y, COLUMN.right, legendY + 10],
    },
  );
  sheet.y = legendY + (view.series.length > 1 ? 24 : 8);
}
