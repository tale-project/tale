'use client';

import { DataTable } from '@tale/ui/data-table/data-table';
import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import { Text } from '@tale/ui/text';
import type { ColumnDef, Row } from '@tanstack/react-table';
import { BarChart3 } from 'lucide-react';
import { useCallback, useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import {
  isDirectApiSlug,
  isSyntheticAgentSlug,
  isEmbeddingSlug,
  isTranscriptionSlug,
  isTtsSlug,
} from '@/lib/shared/constants/usage';
import type { UsageTopAgent } from '@/lib/shared/usage-metrics';

import { DrilldownButton } from '../components/drilldown-button';
import { useUsageFigureColumns } from './usage-figure-columns';

interface TopAgentsTableProps {
  rows: UsageTopAgent[];
  isLoading: boolean;
  onSelectAgent: (agentSlug: string) => void;
}

export function TopAgentsTable({
  rows,
  isLoading,
  onSelectAgent,
}: TopAgentsTableProps) {
  const { t } = useT('analytics');
  const figures = useUsageFigureColumns<UsageTopAgent>('sum');

  const resolveName = useCallback(
    (slug: string): string => {
      if (isDirectApiSlug(slug)) return t('usage.directApi');
      if (isTranscriptionSlug(slug)) return t('usage.transcription');
      // Reached when a TTS row has no real assistant slug (thread without
      // an attached agent) and falls back to the `__tts__` sentinel.
      if (isTtsSlug(slug)) return t('usage.tts');
      if (isEmbeddingSlug(slug)) return t('usage.embedding');
      // Localized display names came from the agent config catalog, which is
      // offline while the agents backend is rebuilt — real agent rows show
      // their raw slug until it returns.
      return slug;
    },
    [t],
  );

  const handleRowClick = useCallback(
    (row: Row<UsageTopAgent>) => {
      const slug = row.original.agentSlug;
      if (!isSyntheticAgentSlug(slug)) onSelectAgent(slug);
    },
    [onSelectAgent],
  );

  // Suppress the pointer/hover affordance on synthetic rows — clicking them
  // is a no-op (no real agent to drill into), so the row should not look
  // clickable. tailwind-merge resolves cursor-default over the row-wide
  // cursor-pointer applied by DataTable when onRowClick is set.
  const rowClassName = useCallback(
    (row: Row<UsageTopAgent>) =>
      isSyntheticAgentSlug(row.original.agentSlug)
        ? 'cursor-default hover:bg-transparent'
        : '',
    [],
  );

  const columns = useMemo<ColumnDef<UsageTopAgent>[]>(
    () => [
      {
        id: 'agent',
        header: t('usage.tables.topAgents.agent'),
        cell: ({ row }) =>
          // Synthetic buckets are not agents to drill into; they stay plain
          // labels, as their rows stay plain rows.
          isSyntheticAgentSlug(row.original.agentSlug) ? (
            <Text
              as="span"
              variant="label"
              className="block max-w-[260px] truncate text-sm"
            >
              {row.original.displayName ?? resolveName(row.original.agentSlug)}
            </Text>
          ) : (
            <DrilldownButton
              name={
                row.original.displayName ?? resolveName(row.original.agentSlug)
              }
              onSelect={() => onSelectAgent(row.original.agentSlug)}
              className="max-w-[260px]"
            />
          ),
        size: 260,
      },
      ...figures,
    ],
    [t, resolveName, figures, onSelectAgent],
  );

  return (
    <MetricsSection title={t('usage.tables.topAgents.title')}>
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row.agentSlug}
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
    </MetricsSection>
  );
}
