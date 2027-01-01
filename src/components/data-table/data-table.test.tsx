import type { ColumnDef } from '@tanstack/react-table';
import { createRef, useState } from 'react';
import { describe, it, expect, vi } from 'vitest';

import { render, screen, within } from '@/tests/utils/render';

import { createSelectColumn } from './column-builders';
import { DataTable } from './data-table';
import type { FilterConfig } from './data-table-filters';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('@tale/ui/error-boundaries/error-scope', () => ({
  useErrorScope: () => ({ organizationId: 'org_test' }),
}));

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

interface TestRow {
  _id: string;
  name: string;
  status: string;
}

const columns: ColumnDef<TestRow>[] = [
  { accessorKey: 'name', header: 'Name' },
  {
    accessorKey: 'status',
    header: 'Status',
    meta: { skeleton: { type: 'badge' } },
  },
];

// The first content column is the `auto`-width flex column (it takes the
// leftover after its siblings' proportional shares), so the explicit `size`
// is asserted on a *later* column — `name` stands in as the flex column.
// `status` declares 200 against `name`'s default 150, so its proportional
// share is 200/350 of the container.
const columnsWithSize: ColumnDef<TestRow>[] = [
  { accessorKey: 'name', header: 'Name' },
  {
    accessorKey: 'status',
    header: 'Status',
    size: 200,
    meta: { skeleton: { type: 'badge' } },
  },
];

const sampleRows: TestRow[] = [
  { _id: '1', name: 'Alice', status: 'active' },
  { _id: '2', name: 'Bob', status: 'inactive' },
  { _id: '3', name: 'Charlie', status: 'active' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getTbody() {
  const rowgroups = screen.getAllByRole('rowgroup');
  // With a header: [thead, tbody]. Initial empty hides thead → [tbody] only.
  const tbody = rowgroups.length > 1 ? rowgroups[1] : rowgroups[0];
  if (!tbody) throw new Error('Could not find tbody rowgroup');
  return tbody;
}

function getSkeletonRows() {
  return within(getTbody())
    .getAllByRole('row')
    .filter((row) => row.querySelector('[class*="animate-pulse"]'));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DataTable columns that are built anew', () => {
  /** Something with a state of its own in a cell, as a row's menu has. */
  function Details({ name }: { name: string }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          {`More about ${name}`}
        </button>
        {open && <p>{`${name} is open`}</p>}
      </>
    );
  }

  /** A list's columns, as it builds them again when the team name arrives. */
  const columnsWith = (team: string): ColumnDef<TestRow>[] => [
    {
      accessorKey: 'name',
      header: () => <button type="button">Sort by name</button>,
      cell: ({ row }) => <Details name={row.original.name} />,
    },
    { id: 'team', header: 'Team', cell: () => team },
  ];

  it('leave open what is open in a row, and the focus where it is', async () => {
    const { user, rerender } = render(
      <DataTable columns={columnsWith('')} data={sampleRows} />,
    );
    const details = screen.getByRole('button', { name: 'More about Bob' });
    await user.click(details);
    expect(screen.getByText('Bob is open')).toBeInTheDocument();

    rerender(<DataTable columns={columnsWith('Red team')} data={sampleRows} />);

    expect(screen.getAllByText('Red team')).toHaveLength(sampleRows.length);
    expect(screen.getByText('Bob is open')).toBeInTheDocument();
    expect(details).toHaveFocus();
  });

  it('leave the focus in a header', () => {
    const { rerender } = render(
      <DataTable columns={columnsWith('')} data={sampleRows} />,
    );
    const sort = screen.getByRole('button', { name: 'Sort by name' });
    sort.focus();

    rerender(<DataTable columns={columnsWith('Red team')} data={sampleRows} />);

    expect(sort).toHaveFocus();
  });
});

describe('DataTable loading states', () => {
  describe('count-loading state (approxRowCount=undefined + loading)', () => {
    it('renders skeleton placeholder rows when count is still loading', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
        />,
      );

      const skeletons = getSkeletonRows();
      expect(skeletons.length).toBe(6);
    });
  });

  describe('skeleton state (approxRowCount > 0 + loading)', () => {
    it('uses the resolved leaf columns and alignment for loading and loaded cells', () => {
      const grouped: ColumnDef<TestRow>[] = [
        {
          header: 'Person',
          columns: [
            { accessorKey: 'name', header: 'Name', size: 200 },
            {
              accessorKey: 'status',
              header: 'Status',
              size: 100,
              meta: { align: 'center', skeleton: { type: 'badge' } },
            },
          ],
        },
      ];
      const { rerender } = render(
        <DataTable columns={grouped} data={[]} approxRowCount={1} isLoading />,
      );
      const loadingCells = within(getTbody()).getAllByRole('cell');
      expect(loadingCells).toHaveLength(2);
      expect(loadingCells[1]).toHaveClass('text-center');
      const widths = loadingCells.map((cell) => cell.style.width);
      rerender(<DataTable columns={grouped} data={[sampleRows[0]]} />);
      const loadedCells = within(getTbody()).getAllByRole('cell');
      expect(loadedCells.map((cell) => cell.style.width)).toEqual(widths);
      expect(loadedCells[1]).toHaveClass('text-center');
    });

    it('renders skeleton rows matching approxRowCount', () => {
      render(
        <DataTable columns={columns} data={[]} approxRowCount={5} isLoading />,
      );

      const skeletons = getSkeletonRows();
      expect(skeletons.length).toBe(5);
    });

    it('renders skeleton rows with infiniteScroll.isInitialLoading', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={8}
          infiniteScroll={{
            hasMore: true,
            onLoadMore: vi.fn(),
            isInitialLoading: true,
          }}
        />,
      );

      const skeletons = getSkeletonRows();
      expect(skeletons.length).toBe(8);
    });
  });

  describe('empty state (approxRowCount=0 + emptyState config)', () => {
    it('shows empty state immediately when count is 0', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={0}
          emptyState={{
            title: 'No items found',
            description: 'Create your first item.',
          }}
        />,
      );

      expect(screen.getByText('No items found')).toBeInTheDocument();
      expect(screen.getByText('Create your first item.')).toBeInTheDocument();
      expect(getSkeletonRows().length).toBe(0);
    });

    it('shows empty state when not loading and data is empty', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          emptyState={{
            title: 'Nothing here',
          }}
        />,
      );

      expect(screen.getByText('Nothing here')).toBeInTheDocument();
    });

    it('shows the empty state’s own action, the moved create action beside it', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={0}
          addAction={{ label: 'New item', onClick: vi.fn() }}
          emptyState={{
            title: 'No items found',
            action: (
              <button type="button" onClick={vi.fn()}>
                Browse examples
              </button>
            ),
          }}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Browse examples' }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'New item' }),
      ).toBeInTheDocument();
    });

    it('does not force a column-size minWidth that would scroll an empty table', () => {
      const { container } = render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={0}
          emptyState={{ title: 'No items found' }}
        />,
      );

      const table = container.querySelector('table');
      expect(table).not.toBeNull();
      // Content-based floor is for data/skeleton only — empty stays at 100% so
      // Sandboxes (and other wide-column settings tables) don't show a lonely
      // horizontal scrollbar under the empty state.
      expect(table).toHaveStyle({ minWidth: '100%' });
    });
  });

  describe('filtered-empty state (active filters + no data)', () => {
    it('shows filtered empty state when search has a value and data is empty', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          search={{
            value: 'nonexistent',
            onChange: vi.fn(),
            placeholder: 'Search...',
          }}
        />,
      );

      // The filtered empty state uses translation keys; check for the no-results message
      const rows = within(getTbody()).getAllByRole('row');
      // Should have a single row with the empty state content, no skeleton rows
      expect(rows.length).toBe(1);
      expect(getSkeletonRows().length).toBe(0);
    });
  });

  describe('data state', () => {
    it('renders data rows when items are loaded', () => {
      render(
        <DataTable columns={columns} data={sampleRows} approxRowCount={3} />,
      );

      expect(screen.getByText('Alice')).toBeInTheDocument();
      expect(screen.getByText('Bob')).toBeInTheDocument();
      expect(screen.getByText('Charlie')).toBeInTheDocument();
      expect(getSkeletonRows().length).toBe(0);
    });
  });

  describe('column width styling', () => {
    it('applies explicit column size to data row cells', () => {
      render(
        <DataTable
          columns={columnsWithSize}
          data={sampleRows}
          approxRowCount={3}
        />,
      );

      const tbody = getTbody();
      const firstDataRow = within(tbody).getAllByRole('row')[0];
      const cells = within(firstDataRow).getAllByRole('cell');
      // First content column flexes → no fixed inline width.
      expect(cells[0].style.width).toBe('');
      // A later column gets its proportional share (200 of the 350 declared
      // floor) as a PLAIN percentage — a `calc()` mixing `%` and `px` is
      // treated as `auto` on a fixed-layout table cell.
      expect(cells[1].style.width).toBe('57.1429%');
    });

    it('applies explicit column size to skeleton row cells', () => {
      render(
        <DataTable
          columns={columnsWithSize}
          data={[]}
          approxRowCount={2}
          isLoading
        />,
      );

      const skeletons = getSkeletonRows();
      const cells = within(skeletons[0]).getAllByRole('cell');
      expect(cells[1].style.width).toBe('57.1429%');
    });
  });

  describe('structural chrome always renders', () => {
    it('renders column headers during loading', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
        />,
      );

      expect(screen.getByText('Name')).toBeInTheDocument();
      expect(screen.getByText('Status')).toBeInTheDocument();
    });

    it('hides column headers on the initial empty state', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={0}
          emptyState={{ title: 'Empty' }}
        />,
      );

      expect(
        screen.queryByRole('columnheader', { name: 'Name' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('columnheader', { name: 'Status' }),
      ).not.toBeInTheDocument();
      expect(screen.getByText('Empty')).toBeInTheDocument();
    });

    it('renders search input during loading', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
          search={{
            value: '',
            onChange: vi.fn(),
            placeholder: 'Search items...',
          }}
        />,
      );

      expect(
        screen.getByPlaceholderText('Search items...'),
      ).toBeInTheDocument();
    });

    it('renders action menu during loading when toolbar chrome is present', () => {
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
          search={{
            value: '',
            onChange: vi.fn(),
            placeholder: 'Search items...',
          }}
          actionMenu={<button>Add Item</button>}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Add Item' }),
      ).toBeInTheDocument();
    });

    it('keeps the primary action reachable on action-only headers', () => {
      // Regression: hiding the toolbar for action-only tables removed the only
      // create affordance from token sources / API keys / teams / triggers.
      render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
          actionMenu={<button>Add Item</button>}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Add Item' }),
      ).toBeInTheDocument();
    });

    it('renders table border container during loading', () => {
      const { container } = render(
        <DataTable
          columns={columns}
          data={[]}
          approxRowCount={undefined}
          isLoading
        />,
      );

      // The border container has the rounded-lg border class
      const borderContainer = container.querySelector('.rounded-lg.border');
      expect(borderContainer).toBeInTheDocument();
    });
  });
});

// #2802: DataTable is the reference for the rule every list follows — an
// empty, unfiltered list has nothing to search or filter, while a search that
// found nothing keeps its box so the query can be cleared.
describe('DataTable search and filters over an empty list', () => {
  function statusFilter(overrides?: Partial<FilterConfig>): FilterConfig {
    return {
      key: 'status',
      title: 'Status',
      options: [{ value: 'active', label: 'Active' }],
      selectedValues: [],
      onChange: vi.fn(),
      ...overrides,
    };
  }

  function renderTable({
    data = [],
    searchValue = '',
    filters = [statusFilter()],
    isLoading = false,
  }: {
    data?: TestRow[];
    searchValue?: string;
    filters?: FilterConfig[];
    isLoading?: boolean;
  } = {}) {
    render(
      <DataTable
        columns={columns}
        data={data}
        isLoading={isLoading}
        search={{
          value: searchValue,
          onChange: vi.fn(),
          placeholder: 'Search items...',
        }}
        filters={filters}
      />,
    );
    return {
      searchBox: screen.getByRole('textbox', { name: 'Search items...' }),
      filterButton: screen.getByRole('button', { name: /filter/i }),
    };
  }

  it('disables search and filters when there is nothing to narrow', () => {
    const { searchBox, filterButton } = renderTable();

    expect(searchBox).toBeDisabled();
    expect(filterButton).toBeDisabled();
  });

  it('keeps both enabled when a search found nothing, so it can be cleared', () => {
    const { searchBox, filterButton } = renderTable({ searchValue: 'zzz' });

    expect(searchBox).toBeEnabled();
    expect(filterButton).toBeEnabled();
  });

  it('keeps both enabled when a filter narrowed the list to nothing', () => {
    const { searchBox, filterButton } = renderTable({
      filters: [statusFilter({ selectedValues: ['active'] })],
    });

    expect(searchBox).toBeEnabled();
    expect(filterButton).toBeEnabled();
  });

  it('keeps a widening filter usable while the search box stays disabled', () => {
    const { searchBox, filterButton } = renderTable({
      filters: [statusFilter({ widensResultSet: true })],
    });

    expect(searchBox).toBeDisabled();
    expect(filterButton).toBeEnabled();
  });

  it('never disables either while the rows are still loading', () => {
    const { searchBox, filterButton } = renderTable({ isLoading: true });

    expect(searchBox).toBeEnabled();
    expect(filterButton).toBeEnabled();
  });

  it('keeps both enabled over a list with rows', () => {
    const { searchBox, filterButton } = renderTable({ data: sampleRows });

    expect(searchBox).toBeEnabled();
    expect(filterButton).toBeEnabled();
  });
});

describe('DataTable addAction contract', () => {
  it('renders the add button in the header at the default (h-9) size', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        search={{
          value: '',
          onChange: vi.fn(),
          placeholder: 'Search items...',
        }}
        addAction={{ label: 'New customer', onClick: vi.fn() }}
      />,
    );

    const btn = screen.getByRole('button', { name: 'New customer' });
    expect(btn).toBeInTheDocument();
    // Default (h-9) size: the create action aligns with the h-9 search/filter
    // controls in the toolbar and matches the empty-state CTA — never `sm`.
    expect(btn).toHaveClass('h-9');
    expect(btn).not.toHaveClass('text-xs');
  });

  it('moves addAction into the empty state when there is no toolbar chrome', () => {
    const onClick = vi.fn();
    render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={0}
        emptyState={{ title: 'No customers' }}
        addAction={{ label: 'New customer', onClick }}
      />,
    );

    // No column header row on the initial empty surface.
    expect(
      screen.queryByRole('columnheader', { name: 'Name' }),
    ).not.toBeInTheDocument();
    // Create lives with the empty copy — not a lone toolbar button.
    expect(
      screen.getAllByRole('button', { name: 'New customer' }),
    ).toHaveLength(1);
    expect(screen.getByText('No customers')).toBeInTheDocument();
  });

  it('keeps addAction in the header when search chrome is present', () => {
    render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={0}
        emptyState={{ title: 'No customers' }}
        search={{
          value: '',
          onChange: vi.fn(),
          placeholder: 'Search items...',
        }}
        addAction={{ label: 'New customer', onClick: vi.fn() }}
      />,
    );

    expect(
      screen.getAllByRole('button', { name: 'New customer' }),
    ).toHaveLength(1);
    expect(screen.getByText('No customers')).toBeInTheDocument();
  });

  // A dialog opened from the add button hands focus back through this ref, so
  // it has to follow the button wherever DataTable renders it: the empty state
  // while there are no rows, the toolbar once there are (a remount).
  it('points triggerRef at the add button in the empty state and in the toolbar', () => {
    const triggerRef = createRef<HTMLButtonElement>();
    const addAction = { triggerRef, label: 'New customer', onClick: vi.fn() };
    const { rerender } = render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={0}
        emptyState={{ title: 'No customers' }}
        addAction={addAction}
      />,
    );

    const inEmptyState = screen.getByRole('button', { name: 'New customer' });
    expect(screen.getByRole('table')).toContainElement(inEmptyState);
    expect(triggerRef.current).toBe(inEmptyState);

    rerender(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        emptyState={{ title: 'No customers' }}
        addAction={addAction}
      />,
    );

    const inToolbar = screen.getByRole('button', { name: 'New customer' });
    expect(screen.getByRole('table')).not.toContainElement(inToolbar);
    expect(inToolbar).not.toBe(inEmptyState);
    expect(triggerRef.current).toBe(inToolbar);
  });

  describe('row selection', () => {
    const selectColumns: ColumnDef<TestRow>[] = [
      createSelectColumn<TestRow>(),
      { accessorKey: 'name', header: 'Name' },
    ];

    it('renders a "Select row" checkbox only on selectable rows', () => {
      render(
        <DataTable
          columns={selectColumns}
          data={sampleRows}
          approxRowCount={3}
          // Bob is non-selectable — the protected-row case.
          enableRowSelection={(row) => row.original.name !== 'Bob'}
        />,
      );

      // Alice + Charlie are selectable; Bob renders no checkbox affordance.
      expect(
        screen.getAllByRole('checkbox', { name: 'Select row' }),
      ).toHaveLength(2);
      const bobRow = screen.getByText('Bob').closest('tr');
      expect(bobRow).not.toBeNull();
      expect(
        within(bobRow as HTMLElement).queryByRole('checkbox'),
      ).not.toBeInTheDocument();
    });

    it('drops the select-all box when no row on the page can be selected', () => {
      render(
        <DataTable
          columns={selectColumns}
          data={sampleRows}
          approxRowCount={3}
          enableRowSelection={() => false}
        />,
      );

      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });

    it('keeps the select-all box while any row can be selected', () => {
      render(
        <DataTable
          columns={selectColumns}
          data={sampleRows}
          approxRowCount={3}
          enableRowSelection={(row) => row.original.name === 'Bob'}
        />,
      );

      expect(
        screen.getByRole('checkbox', { name: 'Select all' }),
      ).toBeInTheDocument();
    });

    it('keeps a checkbox on every row when all rows are selectable', () => {
      render(
        <DataTable
          columns={selectColumns}
          data={sampleRows}
          approxRowCount={3}
          enableRowSelection
        />,
      );

      expect(
        screen.getAllByRole('checkbox', { name: 'Select row' }),
      ).toHaveLength(3);
    });
  });

  it('prefers an explicit actionMenu over addAction', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        search={{
          value: '',
          onChange: vi.fn(),
          placeholder: 'Search items...',
        }}
        actionMenu={<button>Bespoke</button>}
        addAction={{ label: 'New customer', onClick: vi.fn() }}
      />,
    );

    expect(screen.getByRole('button', { name: 'Bespoke' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'New customer' }),
    ).not.toBeInTheDocument();
  });
});

describe('DataTable entity count footer (#2646)', () => {
  it('pluralizes the entity noun for a single row when given { one, other }', () => {
    render(
      <DataTable
        columns={columns}
        data={[sampleRows[0]]}
        approxRowCount={1}
        infiniteScroll={{
          hasMore: false,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'project', other: 'projects' },
        }}
      />,
    );

    expect(screen.getByText('Showing all 1 project')).toBeInTheDocument();
  });

  it('keeps the plural noun for more than one row', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        infiniteScroll={{
          hasMore: false,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'project', other: 'projects' },
        }}
      />,
    );

    expect(screen.getByText('Showing all 3 projects')).toBeInTheDocument();
  });

  it('falls back to the legacy plural-only string for unmigrated callers', () => {
    render(
      <DataTable
        columns={columns}
        data={[sampleRows[0]]}
        approxRowCount={1}
        infiniteScroll={{
          hasMore: false,
          onLoadMore: vi.fn(),
          entityLabel: 'projects',
        }}
      />,
    );

    // Documents the still-imperfect (but unchanged) output for callers that
    // haven't migrated to `{ one, other }` yet — not the desired end state.
    expect(screen.getByText('Showing all 1 projects')).toBeInTheDocument();
  });

  // 2026-09-26 evaluation, E-03: an audit table read "Showing all 30 audit
  // logs" while thousands more were a scroll away.
  it('never claims "all" while more rows can load and no server total exists', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        infiniteScroll={{
          hasMore: true,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'audit log', other: 'audit logs' },
          // What a paginated source counts: the rows loaded so far.
          totalCount: 3,
        }}
      />,
    );

    expect(
      screen.getByText('Showing the first 3 audit logs — scroll for more'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Showing all/)).not.toBeInTheDocument();
  });

  it('keeps "Showing X of Y" while more can load when a real total is known', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        infiniteScroll={{
          hasMore: true,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'audit log', other: 'audit logs' },
          totalCount: 4290,
        }}
      />,
    );

    expect(
      screen.getByText('Showing 3 of 4,290 audit logs'),
    ).toBeInTheDocument();
  });

  it('pluralizes off the total (not the filtered count) for a filtered subset', () => {
    render(
      <DataTable
        columns={columns}
        data={[sampleRows[0]]}
        approxRowCount={1}
        infiniteScroll={{
          hasMore: false,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'project', other: 'projects' },
          totalCount: 5,
        }}
      />,
    );

    expect(screen.getByText('Showing 1 of 5 projects')).toBeInTheDocument();
  });
});

// #3777: a knowledge list searched into a page that failed showed a skeleton
// no request was filling, above a footer promising "scroll for more".
describe('DataTable after a failed request stopped the list', () => {
  it('says the rest could not be loaded instead of "scroll for more"', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        infiniteScroll={{
          hasMore: true,
          loadFailed: true,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'entry', other: 'entries' },
          totalCount: 3,
        }}
      />,
    );

    expect(
      screen.getByText(
        "Showing the first 3 entries — the rest couldn't be loaded",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/scroll for more/)).not.toBeInTheDocument();
  });

  it('counts nothing while its body is a skeleton, though a host already lists rows', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        infiniteScroll={{
          hasMore: false,
          isInitialLoading: true,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'entry', other: 'entries' },
          totalCount: 3,
        }}
      />,
    );

    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });

  // A documents table's folders stand in for a documents read that never
  // answered: nothing more is paged, and still they are not "all".
  it('never says "all" for rows a failed request left short, with nothing more to page', () => {
    render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        infiniteScroll={{
          hasMore: false,
          loadFailed: true,
          onLoadMore: vi.fn(),
          entityLabel: { one: 'entry', other: 'entries' },
          totalCount: 3,
        }}
      />,
    );

    expect(
      screen.getByText(
        "Showing the first 3 entries — the rest couldn't be loaded",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Showing all/)).not.toBeInTheDocument();
  });

  it('says a search found nothing in what loaded, with no skeleton standing in', () => {
    render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={3}
        search={{ value: 'nothing', onChange: vi.fn() }}
        infiniteScroll={{
          hasMore: true,
          loadFailed: true,
          onLoadMore: vi.fn(),
        }}
      />,
    );

    expect(
      screen.getByRole('heading', {
        name: 'No results among the loaded items',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("The rest couldn't be loaded, so it wasn't searched."),
    ).toBeInTheDocument();
    expect(screen.queryByText('No results found')).not.toBeInTheDocument();
    expect(getSkeletonRows()).toHaveLength(0);
  });

  // #3880: a documents level whose folders never answered, with no
  // unfiled documents, read "No documents yet".
  it('is never the empty state with nothing loaded, and keeps its heading level for a search', () => {
    const emptyState = { title: 'No entries yet', headingLevel: 2 as const };
    const stopped = { hasMore: false, loadFailed: true, onLoadMore: vi.fn() };
    const { rerender } = render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={1}
        emptyState={emptyState}
        infiniteScroll={stopped}
      />,
    );

    expect(screen.queryByText('No entries yet')).not.toBeInTheDocument();
    // No skeleton stands in either: the body holds no row at all.
    expect(within(getTbody()).queryAllByRole('row')).toHaveLength(0);

    rerender(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={1}
        emptyState={emptyState}
        search={{ value: 'nothing', onChange: vi.fn() }}
        infiniteScroll={stopped}
      />,
    );
    expect(
      screen.getByRole('heading', {
        level: 2,
        name: 'No results among the loaded items',
      }),
    ).toBeInTheDocument();
  });

  it('keeps the skeleton while a drain is still loading', () => {
    render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={3}
        search={{ value: 'nothing', onChange: vi.fn() }}
        infiniteScroll={{ hasMore: true, onLoadMore: vi.fn() }}
      />,
    );

    expect(
      screen.queryByRole('heading', { name: 'No results found' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', {
        name: 'No results among the loaded items',
      }),
    ).not.toBeInTheDocument();
    expect(getSkeletonRows()).toHaveLength(3);
  });
});

describe('DataTable client-side page size', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({
    _id: String(i),
    name: `Row ${i}`,
    status: 'active',
  }));

  it('counts the footer on the same page size the rows are sliced at', () => {
    // Regression: the table sliced at its own default (20) while the footer
    // fell back to the pagination component's (10), so twelve rendered rows
    // sat under "Showing 1-10 of 12".
    render(
      <DataTable
        columns={columns}
        data={twelve}
        pagination={{
          clientSide: true,
          entityLabel: { one: 'account', other: 'accounts' },
        }}
      />,
    );

    expect(within(getTbody()).getAllByRole('row')).toHaveLength(12);
    expect(screen.getByText('Showing 1-12 of 12 accounts')).toBeInTheDocument();
  });

  it('honours an explicit page size on both halves', () => {
    render(
      <DataTable
        columns={columns}
        data={twelve}
        pagination={{
          clientSide: true,
          pageSize: 5,
          entityLabel: { one: 'account', other: 'accounts' },
        }}
      />,
    );

    expect(within(getTbody()).getAllByRole('row')).toHaveLength(5);
    expect(screen.getByText('Showing 1-5 of 12 accounts')).toBeInTheDocument();
  });
});

describe('DataTable fillHeight', () => {
  function frameOf(container: HTMLElement) {
    const port = container.querySelector(
      '[data-testid="data-table-scrollport"]',
    );
    return port?.parentElement ?? null;
  }

  it('leaves the sticky frame hugging its rows by default', () => {
    const { container } = render(
      <DataTable columns={columns} data={sampleRows} stickyLayout />,
    );

    expect(frameOf(container)).not.toHaveClass('flex-1');
  });

  it('stretches the sticky frame to the bounded height when asked', () => {
    const { container } = render(
      <DataTable columns={columns} data={sampleRows} stickyLayout fillHeight />,
    );

    expect(frameOf(container)).toHaveClass('flex-1');
  });

  it('leaves the frame hugging a no-results state', () => {
    const { container } = render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={0}
        stickyLayout
        fillHeight
        search={{ value: 'zzz', onChange: vi.fn() }}
      />,
    );

    expect(frameOf(container)).not.toHaveClass('flex-1');
  });

  it('stretches while the rows are still skeletons', () => {
    const { container } = render(
      <DataTable
        columns={columns}
        data={[]}
        approxRowCount={5}
        isLoading
        stickyLayout
        fillHeight
      />,
    );

    expect(frameOf(container)).toHaveClass('flex-1');
  });

  it('is inert without stickyLayout, which owns the frame', () => {
    const { container } = render(
      <DataTable columns={columns} data={sampleRows} fillHeight />,
    );

    // The non-sticky layout has no scrollport at all — the page scrolls.
    expect(
      container.querySelector('[data-testid="data-table-scrollport"]'),
    ).toBeNull();
  });
});

describe('DataTable non-sticky wheel scroll', () => {
  it('chains vertical wheel scroll from the table frame to a scrollable ancestor', () => {
    const scrollParent = document.createElement('div');
    scrollParent.style.height = '200px';
    scrollParent.style.overflow = 'auto';
    Object.defineProperty(scrollParent, 'scrollHeight', {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(scrollParent, 'clientHeight', {
      value: 200,
      configurable: true,
    });
    let top = 0;
    Object.defineProperty(scrollParent, 'scrollTop', {
      get: () => top,
      set: (value: number) => {
        top = value;
      },
      configurable: true,
    });

    const inner = document.createElement('div');
    inner.style.height = '800px';

    scrollParent.appendChild(inner);
    document.body.appendChild(scrollParent);

    render(
      <DataTable columns={columns} data={sampleRows} approxRowCount={3} />,
      { container: inner },
    );

    const trap = inner.querySelector('.overflow-x-auto');
    expect(trap).toBeInstanceOf(HTMLElement);
    if (!(trap instanceof HTMLElement)) return;
    Object.defineProperty(trap, 'scrollHeight', {
      value: 400,
      configurable: true,
    });
    Object.defineProperty(trap, 'clientHeight', {
      value: 400,
      configurable: true,
    });

    trap.dispatchEvent(
      new WheelEvent('wheel', { deltaY: 48, bubbles: true, cancelable: true }),
    );

    expect(scrollParent.scrollTop).toBe(48);
  });
});

describe('DataTable row expansion panel', () => {
  it('contains wide expanded content instead of letting the card clip it', async () => {
    const { user } = render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        enableExpanding
        renderExpandedRow={() => <div data-testid="run-panel">panel body</div>}
      />,
    );

    await user.click(screen.getByText('Alice'));
    const panel = screen.getByTestId('run-panel');

    // jsdom does no layout, so pin the containment contract on the wrapper:
    // min-w-0 defeats the grid item's min-width:auto — without it, unbreakable
    // content (mono transcript lines, long ids) inflated the panel past the
    // cell and the card's overflow-hidden cut off the right edge (Stop/Re-run
    // buttons, status badges). overflow-x-auto scrolls genuinely rigid content
    // locally. Layout behavior verified in a real browser.
    const wrapper = panel.parentElement;
    expect(wrapper).toHaveClass('min-w-0');
    expect(wrapper).toHaveClass('overflow-x-auto');
  });

  it('splits chevron expand from row onRowClick when both are armed', async () => {
    const onRowClick = vi.fn();
    const { user } = render(
      <DataTable
        columns={columns}
        data={sampleRows}
        approxRowCount={3}
        enableExpanding
        onRowClick={onRowClick}
        renderExpandedRow={() => <div data-testid="run-panel">panel body</div>}
      />,
    );

    await user.click(screen.getByText('Alice'));
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('run-panel')).not.toBeInTheDocument();

    onRowClick.mockClear();
    const expandButton = screen.getAllByRole('button', {
      name: 'Expand row',
    })[0];
    if (expandButton === undefined) {
      throw new Error('expected Expand row button');
    }
    await user.click(expandButton);
    expect(onRowClick).not.toHaveBeenCalled();
    expect(screen.getByTestId('run-panel')).toBeInTheDocument();
    expect(
      screen.getAllByRole('button', { name: 'Collapse row' })[0],
    ).toBeInTheDocument();
  });
});

describe('DataTable column alignment', () => {
  it('applies meta.align to loaded body cells, not just skeleton placeholders', () => {
    const alignColumns: ColumnDef<TestRow>[] = [
      { accessorKey: 'name', header: 'Name' },
      {
        accessorKey: 'status',
        header: 'Status',
        meta: { align: 'right' },
      },
    ];

    render(
      <DataTable columns={alignColumns} data={sampleRows} approxRowCount={3} />,
    );

    const statusCell = screen.getAllByText('active')[0]?.closest('td');
    expect(statusCell).toHaveClass('text-right');
  });
});

describe('DataTable row-action column accessibility', () => {
  // Every entity table declares its row-action column with an empty header
  // string. Without a label that leaves a `<th>` with no discernible text —
  // a WCAG AA failure (axe `empty-table-header`) that no single table can fix
  // for the others, so the header lives here.
  const actionColumns: ColumnDef<TestRow>[] = [
    { accessorKey: 'name', header: 'Name' },
    {
      id: 'actions',
      header: '',
      meta: { isAction: true },
      cell: () => <button type="button">Edit</button>,
    },
  ];

  it('gives the empty row-action header an accessible name', () => {
    render(
      <DataTable
        columns={actionColumns}
        data={sampleRows}
        approxRowCount={3}
      />,
    );

    const headers = screen.getAllByRole('columnheader');
    const actionHeader = headers[headers.length - 1];
    // Real copy, not the key — this also pins that `common.aria.rowActions`
    // actually resolves rather than leaking the key into the a11y tree.
    expect(actionHeader).toHaveAccessibleName('Row actions');
  });

  it('leaves a column that declares its own header text alone', () => {
    const labelled: ColumnDef<TestRow>[] = [
      { accessorKey: 'name', header: 'Name' },
      {
        id: 'actions',
        header: 'Manage',
        meta: { isAction: true },
        cell: () => <button type="button">Edit</button>,
      },
    ];

    render(
      <DataTable columns={labelled} data={sampleRows} approxRowCount={3} />,
    );

    const headers = screen.getAllByRole('columnheader');
    const actionHeader = headers[headers.length - 1];
    expect(actionHeader).toHaveAccessibleName('Manage');
  });
});

/**
 * The other two header cells that carry no visible label. Both are the same
 * WCAG AA failure the row-action column above already fixed (axe
 * `empty-table-header`), and both belong here rather than in each table's
 * column definitions — no single table can fix them for the others.
 */
describe('DataTable utility column header accessibility', () => {
  const selectColumns: ColumnDef<TestRow>[] = [
    createSelectColumn<TestRow>(),
    { accessorKey: 'name', header: 'Name' },
  ];

  const selectHeader = () => screen.getAllByRole('columnheader')[0];

  it('names the expander column, which never has a visible label', () => {
    render(
      <DataTable
        columns={[{ accessorKey: 'name', header: 'Name' }]}
        data={sampleRows}
        approxRowCount={3}
        enableExpanding
        renderExpandedRow={() => <div>panel</div>}
      />,
    );

    expect(screen.getAllByRole('columnheader')[0]).toHaveAccessibleName(
      'Expand row',
    );
  });

  // The live select-all checkbox carries the name itself. While the table
  // skeletonizes, `SkeletonBox` masks it and marks it `aria-hidden`, so the
  // `<th>` would be left with nothing discernible — the same failure, only
  // transient and therefore easy to miss.
  it('names the select column while the table skeletonizes', () => {
    render(
      <DataTable
        columns={selectColumns}
        data={[]}
        approxRowCount={3}
        isLoading
        enableRowSelection
      />,
    );

    expect(selectHeader()).toHaveAccessibleName('Select all');
  });

  it('does not double the name once the real checkbox is back', () => {
    render(
      <DataTable
        columns={selectColumns}
        data={sampleRows}
        approxRowCount={3}
        enableRowSelection
      />,
    );

    // One name, from the checkbox — not "Select all Select all".
    expect(selectHeader()).toHaveAccessibleName('Select all');
  });

  // No row on the page can be selected, so the select-all box is gone (a
  // synced-only contacts page, a member who cannot delete): the header keeps
  // the column's name instead of going blank.
  it('names the select column when no row can be selected', () => {
    render(
      <DataTable
        columns={selectColumns}
        data={sampleRows}
        approxRowCount={3}
        enableRowSelection={() => false}
      />,
    );

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(selectHeader()).toHaveAccessibleName('Select row');
  });
});

describe('DataTable — error state', () => {
  it('renders the error with a retry instead of the empty state', () => {
    const onRetry = vi.fn();
    render(
      <DataTable
        columns={columnsWithSize}
        data={[]}
        emptyState={{ title: 'No items found', description: 'Create one.' }}
        error={new Error('overview failed')}
        onRetry={onRetry}
      />,
    );

    expect(screen.queryByText('No items found')).not.toBeInTheDocument();
    const retry = screen.getByRole('button', { name: /try ?again/i });
    retry.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  // #3814: a refresh the reader did not start swaps the error state for the
  // loading state, and a focused Try again went with it.
  it('hands the focus its error state held to onErrorFocusLost when the loading state replaces it', async () => {
    const onErrorFocusLost = vi.fn();
    const { rerender } = render(
      <DataTable
        columns={columnsWithSize}
        data={[]}
        error={new Error('overview failed')}
        onRetry={vi.fn()}
        onErrorFocusLost={onErrorFocusLost}
      />,
    );
    screen.getByRole('button', { name: /try ?again/i }).focus();

    rerender(
      <DataTable
        columns={columnsWithSize}
        data={[]}
        isLoading
        onRetry={vi.fn()}
        onErrorFocusLost={onErrorFocusLost}
      />,
    );
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(onErrorFocusLost).toHaveBeenCalledTimes(1);
  });
});

describe('DataTable — preordered window', () => {
  it('preserves host ordering in manual sorting mode while leaving default sorting unchanged', () => {
    const data = [...sampleRows].reverse();
    const sorting = [{ id: 'name', desc: false }];
    const { rerender } = render(
      <DataTable
        columns={columns}
        data={data}
        sorting={{ initialSorting: sorting, onSortingChange: vi.fn() }}
      />,
    );
    expect(within(getTbody()).getAllByRole('row')[0]).toHaveTextContent(
      'Alice',
    );
    rerender(
      <DataTable
        columns={columns}
        data={data}
        sorting={{
          manual: true,
          initialSorting: sorting,
          onSortingChange: vi.fn(),
        }}
      />,
    );
    expect(within(getTbody()).getAllByRole('row')[0]).toHaveTextContent(
      'Charlie',
    );
  });
});
