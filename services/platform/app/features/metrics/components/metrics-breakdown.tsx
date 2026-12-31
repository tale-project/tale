'use client';

import { Tabs } from '@tale/ui/tabs';
import { Text } from '@tale/ui/text';

import { useT } from '@/lib/i18n/client';
import type { MetricsTableView } from '@/lib/shared/metrics-views/types';

import type { MetricsSearch } from '../metrics-search';
import { BreakdownTable } from './breakdown-table';

/**
 * One set of figures broken down several ways, one table at a time. The open
 * tab is in the address, so a link opens the table it was copied from.
 */
export function MetricsBreakdown({
  title,
  tables,
  isLoading,
  search,
  onSearch,
  onOpenAutomation,
}: {
  title: string;
  tables: readonly MetricsTableView[];
  isLoading: boolean;
  search: MetricsSearch;
  onSearch: (patch: Partial<MetricsSearch>) => void;
  onOpenAutomation?: (name: string) => void;
}) {
  const { t } = useT('metrics');
  const [first] = tables;
  if (first === undefined) return null;
  const open = tables.find((table) => table.value === search.by) ?? first;
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-foreground text-base font-semibold">{title}</h3>
      <Tabs
        variant="underline"
        listAriaLabel={title}
        overflowMenu
        overflowMenuLabel={t('breakdown.more')}
        value={open.value}
        onValueChange={(value) =>
          onSearch({ by: value === first.value ? undefined : value })
        }
        items={tables.map((table) => ({
          value: table.value,
          label: table.label,
          content: (
            <div className="flex flex-col gap-2">
              <BreakdownTable
                table={table}
                isLoading={isLoading}
                onSearch={onSearch}
                {...(onOpenAutomation === undefined
                  ? {}
                  : { onOpenAutomation })}
              />
              {table.note !== undefined && (
                <Text as="p" variant="muted" className="text-xs">
                  {table.note}
                </Text>
              )}
            </div>
          ),
        }))}
      />
    </section>
  );
}
