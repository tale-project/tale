'use client';

import { badgeVariants } from '@tale/ui/badge';
import { Button } from '@tale/ui/button';
import { cn } from '@tale/ui/cn';
import { X } from 'lucide-react';

export interface MetricsFilterChip {
  /** Stable key for React. */
  key: string;
  /** Already-translated chip label, e.g. "Team: Growth". */
  label: string;
  /** Clears just this filter. */
  onClear: () => void;
}

interface MetricsFilterChipsProps {
  chips: readonly MetricsFilterChip[];
  onClearAll: () => void;
  /** Already-translated "Clear all" label. */
  clearAllLabel: string;
  /** What a chip's button does, for assistive technology: "Remove Team: Growth". */
  removeLabel: (label: string) => string;
}

/**
 * The filters in use, each a button that takes it out again. Renders nothing
 * without one. The caller supplies translated labels, so the row stays free of
 * any one page's words.
 */
export function MetricsFilterChips({
  chips,
  onClearAll,
  clearAllLabel,
  removeLabel,
}: MetricsFilterChipsProps) {
  if (chips.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-center gap-2">
      {chips.map((chip) => (
        <li key={chip.key} className="max-w-full min-w-0">
          <button
            type="button"
            aria-label={removeLabel(chip.label)}
            title={chip.label}
            onClick={chip.onClear}
            className={cn(
              badgeVariants({ variant: 'outline' }),
              'hover:bg-muted focus-visible:ring-ring max-w-full gap-1 focus-visible:ring-2 focus-visible:outline-none',
            )}
          >
            <span className="min-w-0 truncate leading-4">{chip.label}</span>
            <X className="size-3 shrink-0" aria-hidden="true" />
          </button>
        </li>
      ))}
      <li>
        <Button variant="ghost" size="sm" onClick={onClearAll}>
          {clearAllLabel}
        </Button>
      </li>
    </ul>
  );
}
