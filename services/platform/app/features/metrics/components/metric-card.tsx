'use client';

import { cn } from '@tale/ui/cn';
import { Sparkline } from '@tale/ui/sparkline';
import { StatCard } from '@tale/ui/stat-card-grid';
import { Text } from '@tale/ui/text';
import { Tooltip } from '@tale/ui/tooltip';
import { TrendIndicator } from '@tale/ui/trend-indicator';
import { Link } from '@tanstack/react-router';
import { ChevronRight, CircleHelp } from 'lucide-react';

import {
  isComparable,
  type MetricsCard,
} from '@/lib/shared/metrics-views/types';

/** The metrics pages, by the last part of their address. */
export type MetricsPageName =
  | 'overview'
  | 'usage'
  | 'chats'
  | 'runs'
  | 'projects';

interface MetricCardProps extends Omit<MetricsCard, 'id'> {
  /** The figure day by day, drawn small beside the detail. */
  points?: readonly number[];
  /** The page that says more, opened by the whole card. */
  page?: { organizationId: string; name: MetricsPageName };
}

/** One headline figure: what it is, how much, and how that compares. */
export function MetricCard({
  label,
  value,
  hint,
  detail,
  change,
  points,
  page,
}: MetricCardProps) {
  return (
    <StatCard
      label={
        page === undefined ? (
          label
        ) : (
          <Link
            to={`/dashboard/$id/settings/metrics/${page.name}`}
            params={{ id: page.organizationId }}
            // The link is the label; its box is the card, so all of it opens
            // the page while assistive technology reads the label alone.
            className="group/card focus-visible:after:ring-ring inline-flex items-center gap-0.5 after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset"
          >
            {label}
            <ChevronRight
              className="text-fg-muted size-3.5 shrink-0 transition-transform group-hover/card:translate-x-0.5 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </Link>
        )
      }
      tooltip={
        hint === undefined ? undefined : (
          <Tooltip content={hint}>
            <button
              type="button"
              className="focus-visible:ring-ring relative ml-1 rounded-full focus-visible:ring-2 focus-visible:outline-none"
              aria-label={hint}
            >
              <CircleHelp className="size-3.5" aria-hidden="true" />
            </button>
          </Tooltip>
        )
      }
      value={value}
      // A long figure steps down a size where two cards share a phone's width.
      valueClassName={cn(value.length > 9 && 'text-xl @xl:text-2xl')}
      className={cn(
        'min-w-0 p-4 @xl:p-5',
        page !== undefined && 'hover:bg-muted/50 relative transition-colors',
      )}
    >
      {/* A word too long to stand beside the small line gets the width to
          itself, and the line the row below. */}
      <div className="flex min-h-5 flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-min flex-1 flex-col gap-0.5">
          {/* Nothing to compare with, nothing said: the first days of
              something new have no change. */}
          {change !== undefined &&
            change.value !== null &&
            isComparable(change) && (
              <TrendIndicator
                value={change.value}
                previous={change.previous}
                points={change.share}
                inverted={change.better === 'less'}
                neutral={change.better === undefined}
              />
            )}
          {detail !== undefined && (
            <Text as="p" variant="muted" className="text-xs">
              {detail}
            </Text>
          )}
        </div>
        {points !== undefined && points.length > 2 && (
          <Sparkline
            data={[...points]}
            width={64}
            filled
            color="var(--color-chart-primary)"
            className="ml-auto shrink-0 self-end"
          />
        )}
      </div>
    </StatCard>
  );
}
