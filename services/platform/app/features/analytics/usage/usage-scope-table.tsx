'use client';

import { DataTable } from '@tale/ui/data-table/data-table';
import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import { Text } from '@tale/ui/text';
import type { ColumnDef, Row } from '@tanstack/react-table';
import { BarChart3 } from 'lucide-react';
import { useCallback, useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import type { UsageFigures } from '@/lib/shared/usage-metrics';

import { DrilldownButton } from '../components/drilldown-button';
import { useUsageFigureColumns } from './usage-figure-columns';

/** One team, or one project. */
export interface UsageScopeRow extends UsageFigures {
  /** `null`: the usage that belongs to none. */
  id: string | null;
  label: string;
}

interface UsageScopeTableProps {
  title: string;
  /** What the rows count, under the table. */
  note: string;
  nameHeader: string;
  rows: UsageScopeRow[];
  isLoading: boolean;
  /** Narrows the page to the row's team or project. */
  onSelect: (id: string) => void;
}

/** What each team, or each project, used: the same table for both. */
export function UsageScopeTable({
  title,
  note,
  nameHeader,
  rows,
  isLoading,
  onSelect,
}: UsageScopeTableProps) {
  const { t } = useT('analytics');
  const figures = useUsageFigureColumns<UsageScopeRow>('apart');

  const handleRowClick = useCallback(
    (row: Row<UsageScopeRow>) => {
      if (row.original.id !== null) onSelect(row.original.id);
    },
    [onSelect],
  );
  // The usage of no team and no project is nothing to narrow the page to, so
  // its row does not look clickable.
  const rowClassName = useCallback(
    (row: Row<UsageScopeRow>) =>
      row.original.id === null ? 'cursor-default hover:bg-transparent' : '',
    [],
  );

  const columns = useMemo<ColumnDef<UsageScopeRow>[]>(
    () => [
      {
        id: 'name',
        header: nameHeader,
        cell: ({ row }) => {
          const { id, label } = row.original;
          return id === null ? (
            <Text
              as="span"
              variant="label"
              className="block max-w-[220px] truncate text-sm"
            >
              {label}
            </Text>
          ) : (
            <DrilldownButton
              name={label}
              onSelect={() => onSelect(id)}
              className="max-w-[220px]"
            />
          );
        },
        size: 220,
      },
      ...figures,
    ],
    [nameHeader, figures, onSelect],
  );

  return (
    <MetricsSection title={title}>
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row.id ?? ''}
        isLoading={isLoading}
        approxRowCount={isLoading ? 5 : rows.length}
        onRowClick={handleRowClick}
        rowClassName={rowClassName}
        emptyState={{
          icon: BarChart3,
          title: t('usage.empty.title'),
          description: t('usage.empty.description'),
        }}
      />
      <Text as="p" variant="muted">
        {note}
      </Text>
    </MetricsSection>
  );
}
