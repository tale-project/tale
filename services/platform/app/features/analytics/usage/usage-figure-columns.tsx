'use client';

import type { ColumnDef } from '@tanstack/react-table';
import { useMemo } from 'react';

import { useFormatNumber } from '@/app/hooks/use-format-number';
import { useT } from '@/lib/i18n/client';
import type { UsageFigures } from '@/lib/shared/usage-metrics';

/**
 * The figures every usage table ends in, so a request, a token and a cent are
 * counted, named and set the same way in each of them. `apart` shows input
 * and output tokens each on their own, for the tables a reader looks a team,
 * a project or a person up in; the rankings show their sum.
 *
 * Column sizes double as a table's min-width floor (DataTable sums them):
 * with a 220 px name in front, the widest set stays under the 940 px the
 * settings column gives a table on common laptop widths.
 */
export function useUsageFigureColumns<Row extends UsageFigures>(
  tokens: 'sum' | 'apart',
): ColumnDef<Row>[] {
  const { t } = useT('analytics');
  const { formatNumber, formatCostCents } = useFormatNumber();
  return useMemo(() => {
    const figure = (
      id: string,
      header: string,
      size: number,
      text: (row: UsageFigures) => string,
    ): ColumnDef<Row> => ({
      id,
      header: () => <div className="text-right">{header}</div>,
      cell: ({ row }) => (
        <div className="text-right font-mono text-xs">{text(row.original)}</div>
      ),
      meta: { align: 'right' as const },
      size,
    });
    return [
      figure('requests', t('usage.columns.requests'), 110, (row) =>
        formatNumber(row.requests),
      ),
      ...(tokens === 'apart'
        ? [
            figure('inputTokens', t('usage.columns.inputTokens'), 130, (row) =>
              formatNumber(row.inputTokens),
            ),
            figure(
              'outputTokens',
              t('usage.columns.outputTokens'),
              136,
              (row) => formatNumber(row.outputTokens),
            ),
          ]
        : [
            figure('tokens', t('usage.columns.tokens'), 130, (row) =>
              formatNumber(row.tokens),
            ),
          ]),
      figure('cost', t('usage.columns.cost'), 110, (row) =>
        formatCostCents(row.costCents),
      ),
      figure('listCost', t('usage.columns.listCost'), 180, (row) =>
        formatCostCents(row.listCostCents),
      ),
    ];
  }, [tokens, t, formatNumber, formatCostCents]);
}
