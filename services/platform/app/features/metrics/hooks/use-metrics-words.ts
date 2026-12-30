import { useLocale } from '@tale/ui/i18n/locale-provider';
import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import type { MetricsOptions } from '@/lib/shared/metrics-filter';
import { metricsFormat } from '@/lib/shared/metrics-format';
import { namedText } from '@/lib/shared/metrics-views/named';
import type {
  MetricsNames,
  MetricsWords,
} from '@/lib/shared/metrics-views/types';

/** The reader's language, as the shared descriptions of the pages take it. */
export function useMetricsWords(): MetricsWords {
  const { t } = useT('metrics');
  const { t: tTasks } = useT('tasks');
  const { t: tGovernance } = useT('governance');
  const { locale } = useLocale();
  return useMemo(
    () => ({
      t: (key, values) => t(key, values),
      named: (kind, value) => {
        const text = namedText(kind, value);
        if (text === null) return value;
        return (text.topic === 'tasks' ? tTasks : tGovernance)(text.key);
      },
      format: metricsFormat(locale),
    }),
    [t, tTasks, tGovernance, locale],
  );
}

/** What the ledger's slugs are called; a slug nothing names is shown. */
export function useMetricsNames(
  options: MetricsOptions | undefined,
): MetricsNames {
  return useMemo(() => {
    const nameIn = (facet: 'provider' | 'runtime') => (slug: string) =>
      options?.[facet].find((option) => option.value === slug)?.label ?? slug;
    return { provider: nameIn('provider'), runtime: nameIn('runtime') };
  }, [options]);
}
