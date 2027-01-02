'use client';

import { SkeletonBox } from '@tale/ui/skeleton';
import { useSkeleton } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import type { ReactNode } from 'react';

export interface MetricsRankingItem {
  key: string;
  label: ReactNode;
  /** What the bar measures. */
  value: number;
  /** The value as the reader's language writes it. */
  text: string;
}

interface MetricsRankingProps {
  /** Largest first. */
  items: readonly MetricsRankingItem[];
  /** Shown instead of the list when there is nothing to rank. */
  empty: string;
  /** Rows the list stands in with while it loads. @default 3 */
  loadingRows?: number;
}

const MASK = ' '.repeat(24);

/**
 * A short ranking: names, a bar against the largest, and the figure itself. The
 * figure is always written out, so the bar only repeats it and is left to the
 * eye.
 */
export function MetricsRanking({
  items,
  empty,
  loadingRows = 3,
}: MetricsRankingProps) {
  const loading = useSkeleton();
  const rows = loading
    ? Array.from({ length: loadingRows }, (_, index) => ({
        key: `loading-${index}`,
        label: MASK,
        value: loadingRows - index,
        text: '00,000',
      }))
    : items;
  const largest = Math.max(0, ...rows.map((row) => row.value));
  if (rows.length === 0) {
    return (
      <Text as="p" variant="muted" className="text-sm">
        {empty}
      </Text>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li key={row.key} className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-sm">
              <SkeletonBox>{row.label}</SkeletonBox>
            </span>
            <span className="shrink-0 text-sm font-medium tabular-nums">
              <SkeletonBox>{row.text}</SkeletonBox>
            </span>
          </div>
          <div
            className="bg-muted h-1.5 overflow-hidden rounded-full"
            aria-hidden="true"
          >
            <div
              className="bg-chart-primary h-full rounded-full"
              style={{
                width: `${largest === 0 ? 0 : Math.max(1, (row.value / largest) * 100)}%`,
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
