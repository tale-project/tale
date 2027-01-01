'use client';

import { ArrowDown, ArrowUp, Minus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../lib/cn';
import {
  computePointChange,
  computeTrend,
  formatChange,
} from '../../lib/trend';
import { SkeletonBox } from '../feedback/skeleton';

interface TrendIndicatorProps {
  /** Current-period value. */
  value: number;
  /** Previous-period value to compare against. */
  previous: number | null | undefined;
  /**
   * When true, a DECREASE is good (cost, failures, latency, intervention rate):
   * down → success color, up → failure color. The arrow still points with the
   * raw direction; only the sentiment color flips.
   */
  inverted?: boolean;
  /**
   * The change is neither good nor bad by itself — more requests, fewer runs —
   * so it is a fact without a color.
   */
  neutral?: boolean;
  /**
   * The two values are shares (0 to 1), so the change is a difference in
   * percentage points: a success rate that went from 80% to 90% is 10 points
   * up, not 12.5%.
   */
  points?: boolean;
  /** Trailing context, e.g. "vs last period". Rendered muted. */
  comparisonLabel?: string;
  className?: string;
}

const DIRECTION_ICON = {
  up: ArrowUp,
  down: ArrowDown,
  flat: Minus,
} as const;

/**
 * A compact period-over-period delta badge: a direction arrow + signed
 * percentage, sentiment-colored (green = good, red = bad) with `inverted` for
 * metrics where down is good and `neutral` for the ones where neither way is.
 * Skeleton-aware — masks itself inside a
 * `<Skeletonize loading>`.
 */
export function TrendIndicator({
  value,
  previous,
  inverted = false,
  neutral = false,
  points = false,
  comparisonLabel,
  className,
}: TrendIndicatorProps) {
  const { t, i18n } = useTranslation('common');
  const locale = i18n?.resolvedLanguage ?? i18n?.language ?? 'en';
  const { deltaPct, direction, isComputable } = points
    ? computePointChange(value, previous)
    : computeTrend(value, previous);

  // Sentiment: up is good unless inverted; flat/indeterminate is neutral.
  const sentiment: 'good' | 'bad' | 'neutral' =
    neutral || direction === 'flat' || !isComputable
      ? 'neutral'
      : (direction === 'up') !== inverted
        ? 'good'
        : 'bad';

  const Icon = DIRECTION_ICON[isComputable ? direction : 'flat'];

  const colorClass =
    sentiment === 'good'
      ? 'text-chart-success'
      : sentiment === 'bad'
        ? 'text-chart-failure'
        : 'text-muted-foreground';

  return (
    <SkeletonBox asChild>
      <span
        className={cn(
          'inline-flex items-center gap-1 text-xs font-medium tabular-nums',
          className,
        )}
      >
        <span className={cn('inline-flex items-center gap-0.5', colorClass)}>
          <Icon className="size-3" aria-hidden />
          {isComputable && deltaPct !== null
            ? points
              ? t('trend.points', {
                  change: formatChange(deltaPct, locale, true),
                })
              : formatChange(deltaPct, locale, false)
            : '—'}
        </span>
        {comparisonLabel ? (
          <span className="text-muted-foreground font-normal">
            {comparisonLabel}
          </span>
        ) : null}
      </span>
    </SkeletonBox>
  );
}
