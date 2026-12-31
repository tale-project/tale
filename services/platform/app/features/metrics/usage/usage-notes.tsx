'use client';

import { Button } from '@tale/ui/button';
import { Text } from '@tale/ui/text';
import { toast } from '@tale/ui/use-toast';

import { useBackendMutation } from '@/app/hooks/use-backend-mutation';
import { useT } from '@/lib/i18n/client';
import { priceNote, usageNotes } from '@/lib/shared/metrics-views/usage';
import type { UsageReportResponse } from '@/lib/shared/usage-metrics';

import { useMetricsWords } from '../hooks/use-metrics-words';

/**
 * What the figures above are made of, said where they are read: what a figure
 * leaves out or Tale counted itself, since when the newer measures are
 * recorded, how old the prices are and what a day is. Every line only when
 * there is something to say.
 */
export function UsageNotes({
  organizationId,
  metrics,
}: {
  organizationId: string;
  metrics: UsageReportResponse;
}) {
  const { t } = useT('metrics');
  const words = useMetricsWords();
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-foreground text-sm font-semibold">
        {t('usage.notes.title')}
      </h3>
      <ul className="text-muted-foreground flex max-w-3xl flex-col gap-1.5 text-xs">
        {usageNotes(words, metrics).map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
      <PriceNote organizationId={organizationId} prices={metrics.prices} />
    </section>
  );
}

/** How old the prices behind the OpenRouter figures are, and a way to read
 * them again before the next daily reading. */
function PriceNote({
  organizationId,
  prices,
}: {
  organizationId: string;
  prices: UsageReportResponse['prices'];
}) {
  const { t } = useT('metrics');
  const words = useMetricsWords();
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
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Text as="p" variant="muted" className="text-xs">
        {priceNote(words, prices)}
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
