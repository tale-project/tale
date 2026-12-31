'use client';

import { Badge } from '@tale/ui/badge';
import { Button } from '@tale/ui/button';
import { EmptyState } from '@tale/ui/empty-state';
import { SkeletonBox } from '@tale/ui/skeleton';
import { useSkeleton } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { CircleCheck } from 'lucide-react';
import { useState } from 'react';

import { useT } from '@/lib/i18n/client';
import type { ChatFailure } from '@/lib/shared/chat-metrics';
import { assistantName } from '@/lib/shared/metrics-views/usage';

/** What a stored failure is called; one code has one name on every page. */
function useErrorName(): (code: ChatFailure['code']) => string {
  const { t } = useT('metrics');
  return (code) => t(`chats.errors.${code}`);
}

const MASKED: ChatFailure[] = [0, 1, 2].map((at) => ({
  at,
  code: 'generic',
  provider: null,
  model: ' '.repeat(24),
  agent: null,
}));

/** As many as stand beside the ratings; the rest on request. */
const SHOWN = 8;

/** The newest replies that failed: what went wrong, on which model, when. */
export function RecentErrors({ errors }: { errors: readonly ChatFailure[] }) {
  const { t } = useT('metrics');
  const { formatDate } = useFormatDate();
  const errorName = useErrorName();
  const loading = useSkeleton();
  const [all, setAll] = useState(false);
  const rows = loading ? MASKED : all ? errors : errors.slice(0, SHOWN);
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h3 className="text-foreground text-base font-semibold">
        {t('chats.recentErrors.title')}
      </h3>
      {rows.length === 0 ? (
        <div className="border-border rounded-lg border p-6">
          <EmptyState
            icon={CircleCheck}
            title={t('chats.recentErrors.emptyTitle')}
            description={t('chats.recentErrors.emptyDescription')}
          />
        </div>
      ) : (
        <ul className="border-border divide-border divide-y rounded-lg border">
          {rows.map((row, index) => (
            <li
              key={`${row.at}-${index}`}
              className="flex flex-col gap-1 px-4 py-3"
            >
              <div className="flex items-center justify-between gap-3">
                <Badge variant="destructive" className="min-w-0">
                  {errorName(row.code)}
                </Badge>
                <Text as="span" variant="muted" className="shrink-0 text-xs">
                  <SkeletonBox>
                    {formatDate(new Date(row.at), 'relative')}
                  </SkeletonBox>
                </Text>
              </div>
              <Text as="p" variant="muted" className="text-xs break-words">
                <SkeletonBox>
                  {[
                    row.model,
                    row.displayName ??
                      (row.agent === null
                        ? null
                        : assistantName({ t }, row.agent)),
                  ]
                    .filter(Boolean)
                    .join(' · ') || t('chats.unknownModel')}
                </SkeletonBox>
              </Text>
            </li>
          ))}
        </ul>
      )}
      {!all && errors.length > SHOWN && (
        <Button
          variant="secondary"
          size="sm"
          className="self-center"
          onClick={() => setAll(true)}
        >
          {t('table.more')}
        </Button>
      )}
    </section>
  );
}
