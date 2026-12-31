import { describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, within } from '@/tests/utils/render';

import { Skeletonize } from '../feedback/skeleton-context';
import { ChartTooltip } from './charts/chart-tooltip';
import { MetricsFilterChips } from './metrics-filter-chips';
import { MetricsRanking } from './metrics-ranking';
import { MetricsSwitch } from './metrics-switch';

describe('MetricsFilterChips', () => {
  const chips = () => [
    { key: 'team', label: 'Team: Growth', onClear: vi.fn() },
    { key: 'provider', label: 'AI provider: OpenAI', onClear: vi.fn() },
  ];

  it('is nothing without a filter', () => {
    const { container } = render(
      <MetricsFilterChips
        chips={[]}
        onClearAll={vi.fn()}
        clearAllLabel="Clear filters"
        removeLabel={(label) => `Remove ${label}`}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('takes one filter out, or all of them, by keyboard as well', async () => {
    const list = chips();
    const onClearAll = vi.fn();
    const { user, container } = render(
      <MetricsFilterChips
        chips={list}
        onClearAll={onClearAll}
        clearAllLabel="Clear filters"
        removeLabel={(label) => `Remove ${label}`}
      />,
    );
    await user.tab();
    expect(
      screen.getByRole('button', { name: 'Remove Team: Growth' }),
    ).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(list[0]?.onClear).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClearAll).toHaveBeenCalledOnce();
    expect(list[1]?.onClear).not.toHaveBeenCalled();
    await checkAccessibility(container);
  });
});

describe('MetricsSwitch', () => {
  it('offers the same choices as buttons and, where there is no room, as a select', async () => {
    const onValueChange = vi.fn();
    const { user, container } = render(
      <MetricsSwitch
        label="What the chart shows"
        value="tokens"
        options={[
          { value: 'tokens', label: 'Tokens' },
          { value: 'cost', label: 'Cost' },
        ]}
        onValueChange={onValueChange}
      />,
    );
    const group = screen.getByRole('radiogroup', {
      name: 'What the chart shows',
    });
    expect(within(group).getByRole('radio', { name: 'Tokens' })).toBeChecked();
    await user.click(within(group).getByRole('radio', { name: 'Cost' }));
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith('cost');
    expect(
      screen.getByRole('combobox', { name: 'What the chart shows' }),
    ).toHaveTextContent('Tokens');
    await checkAccessibility(container);
  });
});

describe('MetricsRanking', () => {
  const items = [
    { key: 'a', label: 'Growth', value: 8, text: '$8.00' },
    { key: 'b', label: 'Platform', value: 2, text: '$2.00' },
    { key: 'c', label: 'Nobody', value: 0, text: '$0.00' },
  ];

  it('writes every figure out and draws it against the largest', () => {
    const { container } = render(
      <MetricsRanking items={items} empty="Nothing yet." />,
    );
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Growth$8.00',
      'Platform$2.00',
      'Nobody$0.00',
    ]);
    const widths = [
      ...container.querySelectorAll<HTMLElement>('.bg-chart-primary'),
    ].map((bar) => bar.style.width);
    // Nothing is still a sliver: the row is there.
    expect(widths).toEqual(['100%', '25%', '1%']);
  });

  it('says so when there is nothing to rank, and holds its place while it loads', () => {
    const { rerender } = render(
      <MetricsRanking items={[]} empty="Nothing yet." />,
    );
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
    rerender(
      <Skeletonize loading>
        <MetricsRanking items={[]} empty="Nothing yet." />
      </Skeletonize>,
    );
    expect(screen.queryByText('Nothing yet.')).not.toBeInTheDocument();
  });
});

describe('ChartTooltip', () => {
  const series = [
    { key: 'input', label: 'New input', color: 'blue' },
    { key: 'output', label: 'Output', color: 'green' },
  ];
  // As recharts hands it over: in its own order, with a series it left out.
  const payload = [
    { dataKey: 'output', value: 40 },
    { dataKey: 'input', value: 1_000 },
  ] as unknown as Parameters<typeof ChartTooltip>[0]['payload'];

  const lines = () =>
    screen
      .getAllByRole('definition')
      .map(
        (value) =>
          `${value.previousSibling?.textContent}: ${value.textContent}`,
      );

  it('names the days and every series in the legend’s order, with their sum where they are parts', () => {
    render(
      <ChartTooltip
        active
        label="2026-12-30"
        payload={payload}
        series={series}
        stacked
        xLabelFormatter={(day) => `Day ${day}`}
        valueFormatter={(value) => value.toLocaleString('en')}
      />,
    );
    expect(screen.getByText('Day 2026-12-30')).toBeInTheDocument();
    expect(lines()).toEqual(['New input: 1,000', 'Output: 40', 'Total: 1,040']);
  });

  it('adds nothing up that stands side by side, and leaves a gap a gap', () => {
    render(
      <ChartTooltip
        active
        label="2026-12-30"
        payload={
          [{ dataKey: 'input', value: 3 }] as unknown as Parameters<
            typeof ChartTooltip
          >[0]['payload']
        }
        series={series}
      />,
    );
    expect(lines()).toEqual(['New input: 3', 'Output: —']);
  });

  it('is nothing while nothing is pointed at', () => {
    const { container } = render(
      <ChartTooltip active={false} payload={payload} series={series} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
