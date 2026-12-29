'use client';

import { StatCard, StatCardGrid } from '@tale/ui/stat-card-grid';
import { Tooltip } from '@tale/ui/tooltip';
import { TrendIndicator } from '@tale/ui/trend-indicator';
import { CircleHelp } from 'lucide-react';

import { useFormatNumber } from '@/app/hooks/use-format-number';
import { useT } from '@/lib/i18n/client';
import type {
  UsagePrevSummary,
  UsageSummary,
} from '@/lib/shared/usage-metrics';

interface UsageSummaryCardsProps {
  /** Absent while the first read loads: the cards stand in, masked. */
  summary?: UsageSummary;
  previous?: UsagePrevSummary;
}

function CardHint({ text }: { text: string }) {
  return (
    <Tooltip content={text}>
      <button type="button" className="align-text-bottom" aria-label={text}>
        <CircleHelp className="ml-1 inline-block size-3" />
      </button>
    </Tooltip>
  );
}

export function UsageSummaryCards({
  summary,
  previous,
}: UsageSummaryCardsProps) {
  const { t } = useT('analytics');
  const { formatNumber, formatCostCents, formatPercentShare } =
    useFormatNumber();

  return (
    <StatCardGrid cols={3}>
      <StatCard
        label={t('usage.cards.totalRequests')}
        value={formatNumber(summary?.totalRequests ?? 0)}
        loadingWidth="w-20"
      >
        <div className="mt-0.5">
          <TrendIndicator
            value={summary?.totalRequests ?? 0}
            previous={previous?.totalRequests}
          />
        </div>
      </StatCard>
      <StatCard
        label={t('usage.cards.totalTokens')}
        value={formatNumber(summary?.totalTokens ?? 0)}
        loadingWidth="w-28"
      >
        <div className="mt-0.5">
          <TrendIndicator
            value={summary?.totalTokens ?? 0}
            previous={previous?.totalTokens}
          />
        </div>
      </StatCard>
      <StatCard
        label={t('usage.cards.cachedInput')}
        value={formatPercentShare(
          summary?.totalCachedInputTokens ?? 0,
          summary?.totalInputTokens ?? 0,
        )}
        loadingWidth="w-16"
        tooltip={<CardHint text={t('usage.cards.cachedInputHint')} />}
      />
      <StatCard
        label={t('usage.cards.totalCost')}
        value={formatCostCents(summary?.totalCostCents ?? 0)}
        loadingWidth="w-20"
        tooltip={<CardHint text={t('usage.cards.totalCostHint')} />}
      >
        <div className="mt-0.5">
          <TrendIndicator
            value={summary?.totalCostCents ?? 0}
            previous={previous?.totalCostCents}
            inverted
          />
        </div>
      </StatCard>
      <StatCard
        label={t('usage.cards.listCost')}
        value={formatCostCents(summary?.totalListCostCents ?? 0)}
        loadingWidth="w-20"
        tooltip={<CardHint text={t('usage.cards.listCostHint')} />}
      >
        <div className="mt-0.5">
          <TrendIndicator
            value={summary?.totalListCostCents ?? 0}
            previous={previous?.totalListCostCents}
            inverted
          />
        </div>
      </StatCard>
      <StatCard
        label={t('usage.cards.activeUsers')}
        value={formatNumber(summary?.activeUsers ?? 0)}
        loadingWidth="w-16"
        tooltip={<CardHint text={t('usage.activeUsersTooltip')} />}
      >
        <div className="mt-0.5">
          <TrendIndicator
            value={summary?.activeUsers ?? 0}
            previous={previous?.activeUsers}
          />
        </div>
      </StatCard>
    </StatCardGrid>
  );
}
