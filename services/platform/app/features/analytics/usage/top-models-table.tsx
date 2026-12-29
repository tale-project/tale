'use client';

import { Badge } from '@tale/ui/badge';
import { DataTable } from '@tale/ui/data-table/data-table';
import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import type { ColumnDef, Row } from '@tanstack/react-table';
import { BarChart3 } from 'lucide-react';
import { useCallback, useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import type { UsageTopModel } from '@/lib/shared/usage-metrics';

import { DrilldownButton } from '../components/drilldown-button';
import { useUsageFigureColumns } from './usage-figure-columns';

interface TopModelsTableProps {
  rows: UsageTopModel[];
  isLoading: boolean;
  onSelectModel: (model: string) => void;
}

export function TopModelsTable({
  rows,
  isLoading,
  onSelectModel,
}: TopModelsTableProps) {
  const { t } = useT('analytics');
  const figures = useUsageFigureColumns<UsageTopModel>('sum');

  const handleRowClick = useCallback(
    (row: Row<UsageTopModel>) => {
      onSelectModel(row.original.model);
    },
    [onSelectModel],
  );

  const columns = useMemo<ColumnDef<UsageTopModel>[]>(
    () => [
      {
        id: 'model',
        header: t('usage.tables.topModels.model'),
        meta: { skeleton: { type: 'text-badge' } },
        cell: ({ row }) => (
          <div className="flex max-w-[260px] items-center gap-2">
            <DrilldownButton
              name={row.original.model}
              onSelect={() => onSelectModel(row.original.model)}
              className="flex-1"
            />
            <Badge variant="outline">{row.original.provider}</Badge>
          </div>
        ),
        size: 260,
      },
      ...figures,
    ],
    [t, figures, onSelectModel],
  );

  return (
    <MetricsSection title={t('usage.tables.topModels.title')}>
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => `${row.provider}::${row.model}`}
        isLoading={isLoading}
        approxRowCount={isLoading ? 5 : rows.length}
        onRowClick={handleRowClick}
        emptyState={{
          icon: BarChart3,
          title: t('usage.emptyModels.title'),
          description: t('usage.emptyModels.description'),
        }}
      />
    </MetricsSection>
  );
}
