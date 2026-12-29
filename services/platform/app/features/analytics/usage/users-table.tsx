'use client';

import { DataTable } from '@tale/ui/data-table/data-table';
import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import { Text } from '@tale/ui/text';
import type { ColumnDef } from '@tanstack/react-table';
import { BarChart3 } from 'lucide-react';
import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import { isAutomationSubject } from '@/lib/shared/constants/usage';
import type {
  UsageApiKeyIdentity,
  UsageUserRow,
} from '@/lib/shared/usage-metrics';

import { useUsageFigureColumns } from './usage-figure-columns';

/** What an API key that is not a person belongs to, as the row's second
 * line says it. */
function apiKeyLabel(
  apiKey: UsageApiKeyIdentity,
  t: ReturnType<typeof useT>['t'],
): string {
  switch (apiKey.kind) {
    case 'team':
      return t('usage.tables.users.teamKey', { name: apiKey.teamName ?? '—' });
    case 'project':
      return t('usage.tables.users.projectKey', {
        name: apiKey.projectName ?? '—',
      });
    default:
      return t('usage.tables.users.organizationKey');
  }
}

interface UsersTableProps {
  rows: UsageUserRow[];
  isLoading: boolean;
}

export function UsersTable({ rows, isLoading }: UsersTableProps) {
  const { t } = useT('analytics');
  const figures = useUsageFigureColumns<UsageUserRow>('apart');

  const columns = useMemo<ColumnDef<UsageUserRow>[]>(
    () => [
      {
        id: 'user',
        header: t('usage.tables.users.user'),
        cell: ({ row }) => (
          <div className="flex max-w-[220px] min-w-0 flex-col">
            <Text as="span" variant="label" className="block truncate text-sm">
              {isAutomationSubject(row.original.userId)
                ? t('usage.tables.users.automations')
                : row.original.displayName}
            </Text>
            {row.original.apiKey !== undefined && (
              <Text as="span" variant="muted" className="truncate text-xs">
                {apiKeyLabel(row.original.apiKey, t)}
              </Text>
            )}
          </div>
        ),
        size: 220,
      },
      ...figures,
    ],
    [t, figures],
  );

  return (
    <MetricsSection title={t('usage.tables.users.title')}>
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row.userId}
        isLoading={isLoading}
        approxRowCount={isLoading ? 5 : rows.length}
        emptyState={{
          icon: BarChart3,
          title: t('usage.empty.title'),
          description: t('usage.empty.description'),
        }}
      />
      <Text as="p" variant="muted">
        {t('usage.tables.users.note')}
      </Text>
    </MetricsSection>
  );
}
