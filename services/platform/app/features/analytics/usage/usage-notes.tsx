'use client';

import { Button } from '@tale/ui/button';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { toast } from '@tale/ui/use-toast';

import { useBackendMutation } from '@/app/hooks/use-backend-mutation';
import { useFormatNumber } from '@/app/hooks/use-format-number';
import { useT } from '@/lib/i18n/client';
import type {
  OrgUsageMetrics,
  UsagePrices,
  UsageSummary,
} from '@/lib/shared/usage-metrics';

interface UsageNotesProps {
  organizationId: string;
  summary: UsageSummary;
  olderUsage: OrgUsageMetrics['olderUsage'];
  prices: UsagePrices | undefined;
}

/** A day key (`2026-12-29`) as the date it names, whatever the reader's time
 * zone: the ledger's days are UTC. */
function utcDay(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

/**
 * What the figures above are made of, said where they are read: the part that
 * ran on subscriptions, what a figure leaves out or Tale counted itself,
 * since when the newer measures are recorded, and how old the prices are.
 * Every line only when there is something to say.
 */
export function UsageNotes({
  organizationId,
  summary,
  olderUsage,
  prices,
}: UsageNotesProps) {
  const { t } = useT('analytics');
  const { formatNumber, formatCostCents } = useFormatNumber();
  const { formatDate } = useFormatDate();

  const notes = [
    ...(summary.subscriptionTokens > 0
      ? [
          t('usage.notes.subscription', {
            tokens: formatNumber(summary.subscriptionTokens),
            cost: formatCostCents(summary.subscriptionListCostCents),
          }),
        ]
      : []),
    ...(summary.unpricedTokens > 0
      ? [
          t('usage.notes.unpriced', {
            tokens: formatNumber(summary.unpricedTokens),
          }),
        ]
      : []),
    ...(summary.estimatedTokens > 0
      ? [
          t('usage.notes.estimated', {
            tokens: formatNumber(summary.estimatedTokens),
          }),
        ]
      : []),
    ...(olderUsage === undefined
      ? []
      : [
          olderUsage.detailedSince === null
            ? t('usage.notes.olderOnly')
            : t('usage.notes.older', {
                date: formatDate(utcDay(olderUsage.detailedSince), 'medium', {
                  timezone: 'UTC',
                }),
              }),
        ]),
  ];

  return (
    <div className="flex flex-col gap-1.5">
      {notes.map((note) => (
        <Text key={note} as="p" variant="muted">
          {note}
        </Text>
      ))}
      {prices !== undefined && (
        <PriceNote organizationId={organizationId} prices={prices} />
      )}
    </div>
  );
}

/** How old the prices behind the OpenRouter figures are, and a way to read
 * them again before the next daily reading. */
function PriceNote({
  organizationId,
  prices,
}: {
  organizationId: string;
  prices: UsagePrices;
}) {
  const { t } = useT('analytics');
  const { formatDate } = useFormatDate();
  const refresh = useBackendMutation(
    'lib/providers/price_actions:refreshModelPrices',
    {
      onSuccess: () =>
        toast({ title: t('usage.prices.updated'), variant: 'success' }),
      errorToast: {
        title: t('usage.prices.updateFailed'),
        description: () => t('usage.prices.updateFailedDescription'),
      },
    },
  );
  const line = [
    prices.capturedAt === null
      ? t('usage.prices.none')
      : t('usage.prices.asOf', { date: formatDate(prices.capturedAt) }),
    // A deployment that must not call out is not failing to.
    ...(prices.automatic
      ? prices.failed
        ? [t('usage.prices.failed')]
        : []
      : [t('usage.prices.off')]),
  ].join(' ');
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Text as="p" variant="muted">
        {line}
      </Text>
      {prices.automatic && (
        <Button
          variant="secondary"
          size="sm"
          isLoading={refresh.isPending}
          onClick={() => refresh.mutate({ organizationId })}
        >
          {t('usage.prices.update')}
        </Button>
      )}
    </div>
  );
}
