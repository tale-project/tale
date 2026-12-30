'use client';

import {
  MetricsTable,
  type MetricsColumn,
} from '@tale/ui/metrics/metrics-table';
import {
  BarChart3,
  FolderKanban,
  MessagesSquare,
  ShieldCheck,
  Swords,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useMemo } from 'react';

import type {
  MetricsTableRow,
  MetricsTableView,
} from '@/lib/shared/metrics-views/types';

import type { MetricsSearch } from '../metrics-search';
import { RowName } from './names';

/** What stands over the words of an empty table, by the table. */
const EMPTY_ICONS: Record<string, LucideIcon> = {
  assistants: MessagesSquare,
  models: MessagesSquare,
  errors: ShieldCheck,
  guardrails: ShieldCheck,
  comparisons: Swords,
  agents: Workflow,
  runtimes: Workflow,
  automations: Workflow,
  projects: FolderKanban,
};

interface BreakdownTableProps {
  table: MetricsTableView;
  isLoading: boolean;
  onSearch: (patch: Partial<MetricsSearch>) => void;
  /** Opens an automation from its row. */
  onOpenAutomation?: (name: string) => void;
}

/**
 * One breakdown of a page's figures. A row that stands for something a filter
 * names narrows the whole page to it; one that has a page of its own — an
 * automation, a project — opens that.
 */
export function BreakdownTable({
  table,
  isLoading,
  onSearch,
  onOpenAutomation,
}: BreakdownTableProps) {
  const opens = table.value === 'automations' || table.value === 'projects';
  const { name, columns, select, isSelectable } = useMemo(() => {
    const goTo = (row: MetricsTableRow): (() => void) | undefined => {
      const { narrows, automation } = row;
      if (automation !== undefined && onOpenAutomation !== undefined) {
        return () => onOpenAutomation(automation);
      }
      return narrows === undefined ? undefined : () => onSearch(narrows);
    };
    return {
      select: (row: MetricsTableRow) => goTo(row)?.(),
      isSelectable: (row: MetricsTableRow) => goTo(row) !== undefined,
      name: {
        header: table.nameHeader,
        sortBy: (row: MetricsTableRow) => row.name.toLocaleLowerCase(),
        cell: (row: MetricsTableRow) => (
          <RowName
            name={row.name}
            detail={row.detail}
            opens={opens}
            onSelect={goTo(row)}
          />
        ),
      },
      columns: table.columns.map(
        (
          { id, header, width, sorts },
          index,
        ): MetricsColumn<MetricsTableRow> => ({
          id,
          header,
          ...(width === undefined ? {} : { width }),
          ...(sorts ? { sortBy: (row) => row.cells[index]?.sortBy ?? 0 } : {}),
          cell: (row) => row.cells[index]?.text,
        }),
      ),
    };
  }, [table, opens, onSearch, onOpenAutomation]);
  return (
    <MetricsTable
      caption={table.label}
      name={name}
      columns={columns}
      rows={table.rows}
      getRowId={(row) => row.id}
      isLoading={isLoading}
      {...(table.rows.some((row) => row.share !== undefined)
        ? { share: (row: MetricsTableRow) => row.share ?? 0 }
        : {})}
      onSelect={select}
      isSelectable={isSelectable}
      emptyState={{
        icon: EMPTY_ICONS[table.value] ?? BarChart3,
        ...table.empty,
      }}
    />
  );
}
