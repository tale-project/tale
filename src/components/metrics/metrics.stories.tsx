import type { Meta, StoryObj } from '@storybook/react';
import { ChartCard } from '@tale/ui/chart-card';
import { ChartLegend } from '@tale/ui/chart-legend';
import { CHART_COLORS } from '@tale/ui/chart-theme';
import { StatCard, StatCardGrid } from '@tale/ui/stat-card-grid';
import { TrendIndicator } from '@tale/ui/trend-indicator';
import { useState } from 'react';

import { seriesToLegend, TrendBarChart } from './charts';
import { MetricsFilterChips } from './metrics-filter-chips';
import {
  bucketPoints,
  daysOf,
  resolveMetricsRange,
  type MetricsRangeSelection,
} from './metrics-range';
import { MetricsRangePicker } from './metrics-range-picker';
import { MetricsRanking } from './metrics-ranking';
import { MetricsSwitch } from './metrics-switch';
import { MetricsTable } from './metrics-table';

/**
 * The parts every metrics page is put together from: the days it is about, the
 * filters in use, headline figures with their change, a chart with a switch, a
 * short ranking, and a table that folds its figures where there is no room.
 */
const meta: Meta = {
  title: 'Metrics/Page',
  parameters: { layout: 'padded' },
};

export default meta;
type Story = StoryObj;

const TODAY = '2026-12-30';

interface Team {
  name: string;
  tokens: number;
  cost: number;
  requests: number;
}

const TEAMS: Team[] = [
  {
    name: 'Platform engineering',
    tokens: 65_925_097,
    cost: 48.55,
    requests: 85,
  },
  { name: 'Growth', tokens: 4_954_142, cost: 18.03, requests: 631 },
  { name: 'Customer success', tokens: 2_059_253, cost: 5.13, requests: 267 },
];

const count = (value: number) => value.toLocaleString('en');
const money = (value: number) => `$${value.toFixed(2)}`;

function PageDemo() {
  const [selection, setSelection] = useState<MetricsRangeSelection>({});
  const [team, setTeam] = useState<string | null>('Growth');
  const [bars, setBars] = useState<'day' | 'week'>('day');
  const range = resolveMetricsRange(selection, TODAY);
  const series = [
    { key: 'input', label: 'Input', color: CHART_COLORS.primary, stackId: 't' },
    {
      key: 'output',
      label: 'Output',
      color: CHART_COLORS.success,
      stackId: 't',
    },
  ];
  const points = daysOf(range).map((day, index) => ({
    day,
    input: 200 + ((index * 73) % 160),
    output: 40 + ((index * 31) % 50),
  }));
  return (
    <div className="@container flex max-w-4xl flex-col gap-5">
      <MetricsRangePicker
        selection={selection}
        today={TODAY}
        onChange={setSelection}
        className="self-start"
      />
      <MetricsFilterChips
        chips={
          team === null
            ? []
            : [
                {
                  key: 'team',
                  label: `Team: ${team}`,
                  onClear: () => setTeam(null),
                },
              ]
        }
        onClearAll={() => setTeam(null)}
        clearAllLabel="Clear filters"
        removeLabel={(label) => `Take out ${label}`}
      />
      <StatCardGrid cols={3}>
        <StatCard label="Tokens" value={count(71_446_239)}>
          <TrendIndicator value={71} previous={64} neutral />
        </StatCard>
        <StatCard label="Cost" value={money(21.54)}>
          <TrendIndicator value={21.54} previous={10.24} inverted />
        </StatCard>
        <StatCard label="Success rate" value="91.5%">
          <TrendIndicator value={0.915} previous={0.843} points />
        </StatCard>
      </StatCardGrid>
      <section className="@container flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold">Usage over time</h3>
          <MetricsSwitch
            label="One bar per"
            value={bars}
            options={[
              { value: 'day', label: 'Day' },
              { value: 'week', label: 'Week' },
            ]}
            onValueChange={setBars}
          />
        </div>
        <ChartCard legend={<ChartLegend items={seriesToLegend(series)} />}>
          <TrendBarChart
            data={bucketPoints(points, bars)}
            series={series}
            xKey="day"
            xTickFormatter={(day) => day.slice(5)}
            valueFormatter={count}
          />
        </ChartCard>
      </section>
      <MetricsTable
        caption="Usage by team"
        name={{
          header: 'Team',
          sortBy: (row) => row.name,
          cell: (row) => <span className="text-sm">{row.name}</span>,
        }}
        columns={[
          {
            id: 'tokens',
            header: 'Tokens',
            width: 128,
            sortBy: (row) => row.tokens,
            cell: (row) => count(row.tokens),
          },
          {
            id: 'cost',
            header: 'Cost',
            sortBy: (row) => row.cost,
            cell: (row) => money(row.cost),
          },
          {
            id: 'requests',
            header: 'Requests',
            sortBy: (row) => row.requests,
            cell: (row) => count(row.requests),
          },
        ]}
        rows={TEAMS}
        getRowId={(row) => row.name}
        share={(row) => row.cost / 48.55}
        onSelect={(row) => setTeam(row.name)}
        emptyState={{ title: 'No usage', description: 'Nothing was used.' }}
      />
    </div>
  );
}

export const Page: Story = { render: () => <PageDemo /> };

/** Beside a rail and a panel, or on a phone: the figures that do not fit are
 * in the opened row, and the switch is a select. */
export const Narrow: Story = {
  render: () => (
    <div className="w-90">
      <PageDemo />
    </div>
  ),
};

export const Ranking: Story = {
  render: () => (
    <div className="max-w-sm">
      <MetricsRanking
        items={TEAMS.map((team) => ({
          key: team.name,
          label: team.name,
          value: team.cost,
          text: money(team.cost),
        }))}
        empty="Nothing was used."
      />
    </div>
  ),
};
