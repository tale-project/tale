'use client';

import { cn } from '@tale/ui/cn';
import { Text } from '@tale/ui/text';
import type { MouseEvent, ReactNode } from 'react';

import { useT } from '@/lib/i18n/client';

/**
 * The name of a table's row, and the keyboard's way to what a click on the row
 * does. `DataTable`'s row click is a pointer convenience only — a `<tr>` takes
 * no focus — so a row that narrows the page, or opens something, carries the
 * same action as a real control. Without one it is plain text.
 */
export function RowName({
  name,
  detail,
  onSelect,
  opens = false,
}: {
  name: string;
  /** A quieter second line: whose key it is, who serves the model. */
  detail?: ReactNode;
  onSelect?: () => void;
  /** The click opens a page instead of narrowing this one. */
  opens?: boolean;
}) {
  const { t } = useT('metrics');
  const text = (
    <Text as="span" variant="label" className="block truncate text-sm">
      {name}
    </Text>
  );
  return (
    <div className="flex min-w-0 flex-col">
      {onSelect === undefined ? (
        <span className="min-w-0" title={name}>
          {text}
        </span>
      ) : (
        <button
          type="button"
          aria-label={t(opens ? 'table.open' : 'table.filterBy', { name })}
          title={name}
          onClick={(event: MouseEvent<HTMLButtonElement>) => {
            // The row's own click would do it a second time.
            event.stopPropagation();
            onSelect();
          }}
          className={cn(
            'focus-visible:ring-ring min-w-0 cursor-pointer rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:outline-none',
          )}
        >
          {text}
        </button>
      )}
      {detail !== undefined && (
        <Text as="span" variant="muted" className="truncate text-xs">
          {detail}
        </Text>
      )}
    </div>
  );
}
