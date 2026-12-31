'use client';

import { cn } from '@tale/ui/cn';
import { DataTable } from '@tale/ui/data-table/data-table';
import type { DataTableEmptyStateProps } from '@tale/ui/data-table/data-table-empty-state';
import { DataTableSortHeader } from '@tale/ui/data-table/data-table-sort-header';
import { useResizeObserver } from '@tale/ui/use-resize-observer';
import type { ColumnDef, Row, SortingState } from '@tanstack/react-table';
import { useCallback, useMemo, useState, type ReactNode } from 'react';

/** A figure column. What it shows is text the caller formatted. */
export interface MetricsColumn<Item> {
  id: string;
  header: string;
  cell: (item: Item) => ReactNode;
  /** What the column sorts by; one without it does not sort. */
  sortBy?: (item: Item) => number | string;
  /** The width its longest value needs; a longer header takes what it needs
   * itself. @default 104 */
  width?: number;
}

interface MetricsTableProps<Item> {
  /** Names the table for assistive technology. */
  caption: string;
  /** The first column: what the row is about. */
  name: {
    header: string;
    cell: (item: Item) => ReactNode;
    sortBy: (item: Item) => string;
  };
  /** The figures, the most telling first: a narrow table shows the first ones
   * in its row and the rest once the row is opened. */
  columns: readonly MetricsColumn<Item>[];
  rows: readonly Item[];
  getRowId: (item: Item) => string;
  isLoading?: boolean;
  /** A row's part of the whole, 0 to 1, drawn as a bar under its name. */
  share?: (item: Item) => number;
  /** Narrows the page to the row. The name cell carries the same action as a
   * control: a click on a row is a shortcut, never the only way. */
  onSelect?: (item: Item) => void;
  isSelectable?: (item: Item) => boolean;
  emptyState: DataTableEmptyStateProps;
  /** Rows on one page. @default 10 */
  pageSize?: number;
}

const NAME_WIDTH = 168;
const FIGURE_WIDTH = 104;
const EXPANDER_WIDTH = 48;
/** A header's letters, and what stands beside them: its sort arrow and the
 * cell's padding. */
const HEADER_LETTER_WIDTH = 8;
const HEADER_FRAME_WIDTH = 54;

/** A column is as wide as its header or its values ask for: how long a header
 * is depends on the language. */
function widthOf<Item>(column: MetricsColumn<Item>): number {
  return Math.max(
    column.width ?? FIGURE_WIDTH,
    column.header.length * HEADER_LETTER_WIDTH + HEADER_FRAME_WIDTH,
  );
}

/** How many of the columns fit beside the name; one at least. */
function columnsThatFit(widths: readonly number[], available: number): number {
  const needs = (count: number) =>
    widths.slice(0, count).reduce((sum, width) => sum + width, NAME_WIDTH);
  if (needs(widths.length) <= available) return widths.length;
  let fit = 1;
  // A table that leaves columns out needs room for the row's opener as well.
  while (
    fit + 1 < widths.length &&
    needs(fit + 1) + EXPANDER_WIDTH <= available
  ) {
    fit += 1;
  }
  return fit;
}

/**
 * The metrics pages' table: names on the left, figures on the right, sorted by
 * any of them, one short page at a time. It answers to its own width — beside
 * the rail and a section panel that is far less than the window's — by leaving
 * out the figures that do not fit and offering them in the opened row, so on a
 * phone every number is still there and nothing scrolls sideways.
 */
export function MetricsTable<Item>({
  caption,
  name,
  columns,
  rows,
  getRowId,
  isLoading = false,
  share,
  onSelect,
  isSelectable = () => true,
  emptyState,
  pageSize = 10,
}: MetricsTableProps<Item>) {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [sorting, setSorting] = useState<SortingState>([]);
  // The first width comes with the element, before it is painted: a table
  // that drew every column first would shift as it dropped some.
  const measure = useCallback((element: HTMLDivElement | null) => {
    setFrame(element);
    if (element !== null) setWidth(element.clientWidth);
  }, []);
  useResizeObserver(frame, (entry) =>
    setWidth(Math.round(entry.contentRect.width)),
  );

  const fit =
    width === null || width === 0
      ? columns.length
      : columnsThatFit(columns.map(widthOf), width);
  const shown = columns.slice(0, fit);
  const folded = columns.slice(fit);

  const definitions = useMemo<ColumnDef<Item>[]>(
    () => [
      {
        id: 'name',
        accessorFn: name.sortBy,
        header: ({ column }) => (
          <DataTableSortHeader column={column} label={name.header} />
        ),
        size: NAME_WIDTH,
        meta: { flex: true },
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col gap-1.5">
            {name.cell(row.original)}
            {share !== undefined && (
              <div
                className="bg-muted h-1 w-full max-w-56 overflow-hidden rounded-full"
                aria-hidden="true"
              >
                <div
                  className="bg-chart-primary h-full rounded-full"
                  style={{
                    width: `${Math.min(100, Math.max(0, share(row.original) * 100))}%`,
                  }}
                />
              </div>
            )}
          </div>
        ),
      },
      ...shown.map((column): ColumnDef<Item> => {
        const { sortBy } = column;
        return {
          id: column.id,
          ...(sortBy === undefined
            ? { enableSorting: false }
            : { accessorFn: sortBy, sortDescFirst: true }),
          header: ({ column: control }) =>
            sortBy === undefined ? (
              column.header
            ) : (
              <DataTableSortHeader
                column={control}
                label={column.header}
                align="end"
              />
            ),
          size: widthOf(column),
          meta: { align: 'right' },
          cell: ({ row }) => (
            <span className="text-sm tabular-nums">
              {column.cell(row.original)}
            </span>
          ),
        };
      }),
    ],
    [name, shown, share],
  );

  const data = useMemo(() => [...rows], [rows]);
  const rowClassName = useCallback(
    (row: Row<Item>) =>
      onSelect !== undefined && !isSelectable(row.original)
        ? 'cursor-default hover:bg-transparent'
        : '',
    [onSelect, isSelectable],
  );

  return (
    <div ref={measure} className="min-w-0">
      <DataTable
        caption={caption}
        columns={definitions}
        data={data}
        getRowId={getRowId}
        isLoading={isLoading}
        approxRowCount={isLoading ? 5 : rows.length}
        sorting={{ initialSorting: sorting, onSortingChange: setSorting }}
        {...(rows.length > pageSize
          ? { pagination: { clientSide: true, pageSize } }
          : {})}
        {...(folded.length > 0
          ? {
              enableExpanding: true,
              renderExpandedRow: (row: Row<Item>) => (
                <FoldedFigures item={row.original} columns={folded} />
              ),
            }
          : {})}
        {...(onSelect === undefined
          ? {}
          : {
              onRowClick: (row: Row<Item>) => onSelect(row.original),
              isRowClickable: (row: Row<Item>) => isSelectable(row.original),
            })}
        rowClassName={rowClassName}
        emptyState={emptyState}
      />
    </div>
  );
}

/** The figures a narrow table left out of a row, under it. */
function FoldedFigures<Item>({
  item,
  columns,
}: {
  item: Item;
  columns: readonly MetricsColumn<Item>[];
}) {
  return (
    <dl className={cn('grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 py-2')}>
      {columns.map((column) => (
        <div key={column.id} className="contents">
          <dt className="text-muted-foreground text-xs">{column.header}</dt>
          <dd className="text-right text-xs tabular-nums">
            {column.cell(item)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
