import { useLocale } from '@tale/ui/i18n/locale-provider';

import { metricsFormat, type MetricsFormat } from '@/lib/shared/metrics-format';

/** How the metrics write their figures, in the reader's language. */
export function useMetricsFormat(): MetricsFormat {
  const { locale } = useLocale();
  return metricsFormat(locale);
}
