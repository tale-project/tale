'use client';

import { MetricsSection } from '@tale/ui/metrics/metrics-section';
import { StatCard, StatCardGrid } from '@tale/ui/stat-card-grid';
import { Text } from '@tale/ui/text';
import { TrendIndicator } from '@tale/ui/trend-indicator';
import type { ReactNode } from 'react';

import { useFormatNumber } from '@/app/hooks/use-format-number';
import { useT } from '@/lib/i18n/client';
import type { ProjectUsage } from '@/lib/shared/usage-metrics';

interface ProjectUsageSectionProps {
  usage: ProjectUsage;
  periodDays: number;
}

/**
 * What the project used of AI: every chat, agent run and automation in it,
 * from the same ledger as the organization's usage page. The spend card above
 * is the task agents' alone.
 */
export function ProjectUsageSection({
  usage: { current, previous },
  periodDays,
}: ProjectUsageSectionProps) {
  const { t } = useT('tasks');
  const { formatNumber, formatCostCents, formatPercentShare } =
    useFormatNumber();

  const card = (
    label: string,
    text: string,
    [value, before]: [number, number],
    options: { inverted?: boolean; detail?: ReactNode } = {},
  ) => (
    <StatCard label={label} value={text}>
      <div className="mt-0.5 flex flex-col gap-1">
        <TrendIndicator
          value={value}
          previous={before}
          inverted={options.inverted}
        />
        {options.detail !== undefined && (
          <Text as="p" variant="muted" className="text-xs">
            {options.detail}
          </Text>
        )}
      </div>
    </StatCard>
  );

  return (
    <MetricsSection title={t('metrics.usage.title', { days: periodDays })}>
      <StatCardGrid cols={4}>
        {card(
          t('metrics.usage.inputTokens'),
          formatNumber(current.inputTokens),
          [current.inputTokens, previous.inputTokens],
          {
            detail: t('metrics.usage.cached', {
              share: formatPercentShare(
                current.cachedInputTokens,
                current.inputTokens,
              ),
            }),
          },
        )}
        {card(
          t('metrics.usage.outputTokens'),
          formatNumber(current.outputTokens),
          [current.outputTokens, previous.outputTokens],
          {
            detail: t('metrics.usage.requests', {
              count: current.requests,
            }),
          },
        )}
        {card(
          t('metrics.usage.cost'),
          formatCostCents(current.costCents),
          [current.costCents, previous.costCents],
          { inverted: true, detail: t('metrics.usage.costDetail') },
        )}
        {card(
          t('metrics.usage.listCost'),
          formatCostCents(current.listCostCents),
          [current.listCostCents, previous.listCostCents],
          { inverted: true, detail: t('metrics.usage.listCostDetail') },
        )}
      </StatCardGrid>
      <Text as="p" variant="muted">
        {t('metrics.usage.note')}
      </Text>
    </MetricsSection>
  );
}
