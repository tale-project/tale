'use client';

import { cn } from '@tale/ui/cn';
import { useT } from '@tale/ui/i18n/client';
import type { Column } from '@tanstack/react-table';
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';

interface DataTableSortHeaderProps<Row> {
  column: Column<Row>;
  label: string;
  /** Where the column's cells sit: its header has to sit there too. */
  align?: 'start' | 'end';
}

/**
 * A column header that sorts its table: a column's `header` renders it, and
 * nothing else about the table changes. The label carries the state as an
 * icon, and says it to assistive technology, which cannot see the icon.
 */
export function DataTableSortHeader<Row>({
  column,
  label,
  align = 'start',
}: DataTableSortHeaderProps<Row>) {
  const { t } = useT('common');
  const sorted = column.getIsSorted();
  const Icon =
    sorted === 'asc' ? ArrowUp : sorted === 'desc' ? ArrowDown : ChevronsUpDown;
  return (
    <button
      type="button"
      className={cn(
        // It reaches into the cell's padding, so that its label stands in line
        // with the values below it — and may be that much wider.
        'text-fg-base hover:text-fg-base focus-visible:ring-ring inline-flex max-w-[calc(100%+0.5rem)] items-center gap-1 rounded px-2 py-1 font-medium focus-visible:ring-1 focus-visible:outline-none',
        align === 'end' ? '-mr-2 justify-end' : '-ml-2 justify-start',
      )}
      onClick={column.getToggleSortingHandler()}
    >
      <span className="truncate">{label}</span>
      <Icon
        className="text-muted-foreground size-3.5 shrink-0"
        aria-hidden="true"
      />
      <span className="sr-only">
        ,{' '}
        {t(
          sorted === 'asc'
            ? 'aria.sortAscending'
            : sorted === 'desc'
              ? 'aria.sortDescending'
              : 'aria.sortAvailable',
        )}
      </span>
    </button>
  );
}
