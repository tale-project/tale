import type { FilterConfig } from '@tale/ui/filters/filter-panel';
import type { MetricsFilterChip } from '@tale/ui/metrics/metrics-filter-chips';
import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import {
  USAGE_BILLINGS,
  type MetricsFacet,
  type MetricsFilter,
  type MetricsOption,
  type MetricsOptions,
} from '@/lib/shared/metrics-filter';
import { assistantName, sourceName } from '@/lib/shared/metrics-views/usage';

import { useMetricsWords } from '../hooks/use-metrics-words';
import type { MetricsSearch } from '../metrics-search';

/** The facets in the order the filter lists them: who and where, then what
 * served it, then what asked for it. */
const LISTED: readonly MetricsFacet[] = [
  'team',
  'project',
  'person',
  'provider',
  'model',
  'source',
  'runtime',
  'agent',
  'billing',
];

/** Lists that can run long: each gets a search once it does. */
const LONG_LIST = 10;

/**
 * The filter of a metrics page: the facets it can answer for as sections of
 * the shared filter panel, and a chip for each one in use. A value that is set
 * but no longer offered — a deleted team in an old link — is listed all the
 * same, so it can be taken out again.
 */
export function useFilterChoices({
  facets,
  filter,
  options,
  onSearch,
}: {
  facets: readonly MetricsFacet[];
  filter: MetricsFilter;
  options: MetricsOptions | undefined;
  onSearch: (patch: Partial<MetricsSearch>) => void;
}): {
  sections: FilterConfig[];
  chips: MetricsFilterChip[];
  /** There is nothing to choose from, or not yet. */
  isEmpty: boolean;
} {
  const { t } = useT('metrics');
  const words = useMetricsWords();
  return useMemo(() => {
    const offeredBy = (facet: MetricsFacet): MetricsOption[] => {
      if (facet === 'billing') {
        return USAGE_BILLINGS.map((value) => ({
          value,
          label: t(`billing.${value}`),
        }));
      }
      if (facet === 'source') {
        return (options?.source ?? []).map((value) => ({
          value,
          label: sourceName(words, value),
        }));
      }
      if (facet === 'agent') {
        return (options?.agent ?? []).map(({ value, label }) => ({
          value,
          // A slug of Tale's own comes without a name.
          label: label === value ? assistantName(words, value) : label,
        }));
      }
      return options?.[facet] ?? [];
    };
    const goneName = (facet: MetricsFacet, value: string): string => {
      // Until the choices are read, nothing is known to be gone.
      if (options === undefined) return '…';
      if (facet === 'team') return t('filter.gone.team');
      if (facet === 'project') return t('filter.gone.project');
      if (facet === 'person') return t('filter.gone.person');
      if (facet === 'agent') return assistantName(words, value);
      return facet === 'source' ? sourceName(words, value) : value;
    };
    const list = LISTED.filter((facet) => facets.includes(facet)).map(
      (facet) => {
        const selected = [...(filter[facet] ?? [])];
        const offered = offeredBy(facet);
        const missing = selected
          .filter((value) => !offered.some((option) => option.value === value))
          .map((value) => ({ value, label: goneName(facet, value) }));
        return { facet, selected, choices: [...offered, ...missing] };
      },
    );
    const withChoices = list.filter(({ choices }) => choices.length > 0);
    const isEmpty = options === undefined || withChoices.length === 0;
    return {
      isEmpty,
      // An empty filter keeps its facets, so that its button has its place
      // before the choices arrive and nothing moves when they do.
      sections: (isEmpty ? list : withChoices).map(
        ({ facet, selected, choices }) => ({
          key: facet,
          title: t(`filter.facets.${facet}`),
          options: choices,
          selectedValues: selected,
          multiSelect: true,
          searchable: choices.length > LONG_LIST,
          onChange: (values: string[]) =>
            onSearch({ [facet]: values.join(',') || undefined }),
        }),
      ),
      chips: list
        .filter(({ selected }) => selected.length > 0)
        .map(({ facet, selected, choices }) => ({
          key: facet,
          label: t('filter.chip', {
            facet: t(`filter.facets.${facet}`),
            values: selected
              .map(
                (value) =>
                  choices.find((choice) => choice.value === value)?.label ??
                  value,
              )
              .join(', '),
          }),
          onClear: () => onSearch({ [facet]: undefined }),
        })),
    };
  }, [facets, filter, options, onSearch, words, t]);
}
