import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, within } from '@/tests/utils/render';

import { MetricsTable, type MetricsColumn } from './metrics-table';

interface Row {
  id: string;
  name: string;
  tokens: number;
  cost: number;
}

const ROWS: Row[] = [
  { id: 'a', name: 'Growth', tokens: 300, cost: 1 },
  { id: 'b', name: 'Platform', tokens: 900, cost: 0 },
  { id: 'c', name: 'Automations', tokens: 100, cost: 5 },
];

const COLUMNS: MetricsColumn<Row>[] = [
  {
    id: 'tokens',
    header: 'Tokens',
    sortBy: (row) => row.tokens,
    cell: (row) => String(row.tokens),
  },
  {
    id: 'cost',
    header: 'Cost',
    sortBy: (row) => row.cost,
    cell: (row) => `$${row.cost}`,
  },
];

/** jsdom lays nothing out: the width the table finds is the one set here. */
function setWidth(width: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
}
afterEach(() => vi.restoreAllMocks());

function setup(
  props: Partial<Parameters<typeof MetricsTable<Row>>[0]> = {},
  width = 1000,
) {
  setWidth(width);
  return render(
    <MetricsTable
      caption="By team"
      name={{
        header: 'Team',
        cell: (row) => <span>{row.name}</span>,
        sortBy: (row) => row.name,
      }}
      columns={COLUMNS}
      rows={ROWS}
      getRowId={(row) => row.id}
      emptyState={{ title: 'No usage', description: 'Nothing here.' }}
      {...props}
    />,
  );
}

const names = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent);

describe('MetricsTable', () => {
  it('shows every figure where there is room, in the order it is given', () => {
    setup();
    expect(screen.getByRole('table', { name: 'By team' })).toBeInTheDocument();
    expect(names()).toEqual(['Growth', 'Platform', 'Automations']);
    expect(screen.getByRole('button', { name: /^Cost/ })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /expand/i }),
    ).not.toBeInTheDocument();
  });

  it('sorts by a figure, the largest first, and by name', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('button', { name: /^Tokens/ }));
    expect(names()).toEqual(['Platform', 'Growth', 'Automations']);
    await user.click(screen.getByRole('button', { name: /^Tokens/ }));
    expect(names()).toEqual(['Automations', 'Growth', 'Platform']);
    await user.click(screen.getByRole('button', { name: /^Team/ }));
    expect(names()).toEqual(['Automations', 'Growth', 'Platform']);
  });

  it('folds the figures that do not fit into the opened row', async () => {
    const { user } = setup({}, 320);
    expect(
      screen.queryByRole('button', { name: /^Cost/ }),
    ).not.toBeInTheDocument();
    const [first] = screen.getAllByRole('button', { name: /expand/i });
    if (first === undefined) throw new Error('no row opens');
    await user.click(first);
    // The very same figure, under its name.
    expect(screen.getByText('Cost').tagName).toBe('DT');
    expect(screen.getByText('$1').tagName).toBe('DD');
  });

  it('is as wide as a long header asks for: which figures fit depends on the language', () => {
    const wordy = COLUMNS.map((column) =>
      Object.assign({}, column, {
        header: `${column.header} aus dem Zwischenspeicher`,
      }),
    );
    setup({ columns: wordy }, 460);
    // The same width holds both short headers, and only one long one.
    expect(
      screen.getAllByRole('button', { name: /^(Tokens|Cost) aus/ }),
    ).toHaveLength(1);
  });

  it('narrows to a row on a click, and only to one that can be narrowed to', async () => {
    const onSelect = vi.fn();
    const { user } = setup({ onSelect, isSelectable: (row) => row.id !== 'c' });
    await user.click(screen.getByText('Growth'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(ROWS[0]);
    await user.click(screen.getByText('Automations'));
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('shows ten rows at a time', async () => {
    const many = Array.from({ length: 23 }, (_, index) => ({
      id: String(index),
      name: `Team ${index}`,
      tokens: index,
      cost: 0,
    }));
    const { user } = setup({ rows: many });
    expect(names()).toHaveLength(10);
    await user.click(screen.getByRole('button', { name: /next/i }));
    expect(names()[0]).toBe('Team 10');
  });

  it('says what is missing when there is nothing to list', () => {
    setup({ rows: [] });
    expect(screen.getByText('No usage')).toBeInTheDocument();
  });

  it('passes an axe audit, wide and folded', async () => {
    const wide = setup();
    await checkAccessibility(wide.container);
    wide.unmount();
    const narrow = setup({}, 320);
    await checkAccessibility(narrow.container);
  });
});
