'use client';

import { SkeletonBox } from '@tale/ui/skeleton';
import { useSkeleton } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import { Link } from '@tanstack/react-router';
import {
  Bot,
  CircleCheck,
  MessageSquareWarning,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

import { useT } from '@/lib/i18n/client';
import type { Trouble } from '@/lib/shared/metrics-views/overview';

const ICONS: Record<Trouble['kind'], LucideIcon> = {
  automation: Workflow,
  agent: Bot,
  reply: MessageSquareWarning,
};

/** What failed most in the range, each with the way to the page that says
 * more about it. */
export function Attention({
  organizationId,
  troubles,
}: {
  organizationId: string;
  troubles: readonly Trouble[];
}) {
  const { t } = useT('metrics');
  const loading = useSkeleton();
  if (loading) {
    return (
      <ul className="flex flex-col gap-3">
        {[0, 1, 2].map((row) => (
          <li key={row}>
            <SkeletonBox fullWidth>
              <div className="h-8 w-full" />
            </SkeletonBox>
          </li>
        ))}
      </ul>
    );
  }
  if (troubles.length === 0) {
    return (
      <Text as="p" variant="muted" className="flex items-center gap-2 text-sm">
        <CircleCheck
          className="text-chart-success size-4 shrink-0"
          aria-hidden="true"
        />
        {t('overview.attention.none')}
      </Text>
    );
  }
  return (
    <ul className="divide-border -my-2 divide-y">
      {troubles.map(({ key, kind, name, detail, page, by }) => {
        const Icon = ICONS[kind];
        return (
          <li key={key}>
            <Link
              to={`/dashboard/$id/settings/metrics/${page}`}
              params={{ id: organizationId }}
              search={{ by }}
              className="hover:bg-muted/50 focus-visible:ring-ring -mx-2 flex items-center gap-3 rounded-md px-2 py-2 focus-visible:ring-2 focus-visible:outline-none"
            >
              <Icon
                className="text-muted-foreground size-4 shrink-0"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
              <Text as="span" variant="muted" className="shrink-0 text-xs">
                {detail}
              </Text>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
