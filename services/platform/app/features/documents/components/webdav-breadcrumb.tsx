'use client';

import { Server } from 'lucide-react';

import { useT } from '@/lib/i18n/client';

export interface WebdavPathCrumb {
  /** The folder's id; the server's top level has none. */
  id: string | undefined;
  name: string;
}

interface WebdavBreadcrumbProps {
  /** From the server's top level down to the folder on screen. */
  path: readonly WebdavPathCrumb[];
  /** The top level's name, which no folder carries. */
  rootLabel: string;
  /** Go up to the crumb at `index`. */
  onNavigate: (index: number) => void;
}

/**
 * Where in the server the list is: each folder above the one on screen is a
 * button that goes back up to it, and the folder on screen names the page.
 * The top level shows its name in words, never a bare icon.
 */
export function WebdavBreadcrumb({
  path,
  rootLabel,
  onNavigate,
}: WebdavBreadcrumbProps) {
  const { t } = useT('documents');
  return (
    <nav aria-label={t('breadcrumb.navigation')}>
      <ol className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {path.map((crumb, index) => {
          const isCurrent = index === path.length - 1;
          const label = index === 0 ? rootLabel : crumb.name;
          const content = (
            <>
              {index === 0 && (
                <Server className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span className="min-w-0 truncate">{label}</span>
            </>
          );
          return (
            <li
              key={crumb.id ?? 'root'}
              className="flex min-w-0 items-center gap-2"
            >
              {isCurrent ? (
                <span
                  aria-current="page"
                  className="text-foreground flex min-w-0 items-center gap-1.5 font-medium"
                >
                  {content}
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onNavigate(index)}
                    className="hover:text-primary focus-visible:ring-ring flex min-w-0 items-center gap-1.5 rounded-sm hover:underline focus-visible:ring-1 focus-visible:outline-none"
                  >
                    {content}
                  </button>
                  <span aria-hidden="true">/</span>
                </>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
