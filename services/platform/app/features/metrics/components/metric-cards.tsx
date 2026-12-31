'use client';

import { StatCardGrid } from '@tale/ui/stat-card-grid';

import type { MetricsCard } from '@/lib/shared/metrics-views/types';

import { MetricCard } from './metric-card';

/** The headline figures of a page, or of a part of one. */
export function MetricCards({
  cards,
  cols = 4,
}: {
  cards: readonly MetricsCard[];
  cols?: 3 | 4;
}) {
  return (
    <StatCardGrid cols={cols}>
      {cards.map((card) => (
        <MetricCard key={card.id} {...card} />
      ))}
    </StatCardGrid>
  );
}
