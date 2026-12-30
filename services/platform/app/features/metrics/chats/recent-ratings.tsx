'use client';

import { Button } from '@tale/ui/button';
import { CatalogLoadError } from '@tale/ui/catalog/catalog-view';
import { EmptyState } from '@tale/ui/empty-state';
import { MetricsSwitch } from '@tale/ui/metrics/metrics-switch';
import { ReadMore } from '@tale/ui/read-more';
import { SkeletonText } from '@tale/ui/skeleton';
import { Skeletonize } from '@tale/ui/skeleton-context';
import { Switch } from '@tale/ui/switch';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { DEFAULT_LIST_PAGE_SIZE } from '@tale/ui/use-list-page';
import { Scale, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useState } from 'react';

import { useBackendQuery } from '@/app/hooks/use-backend-query';
import { useCachedPaginatedQuery } from '@/app/hooks/use-cached-paginated-query';
import { failureDetail } from '@/app/lib/backend/adapters';
import type { ReturnsOf } from '@/app/lib/backend/contract';
import type { MetricsReadArgs } from '@/app/lib/backend/contract/metrics';
import { useT } from '@/lib/i18n/client';
import { assistantName } from '@/lib/shared/metrics-views/usage';

type Rating = ReturnsOf<'feedback/queries:listRecentFeedback'>['page'][number];

/** As many as the errors beside them; the rest on request. */
const SHOWN = 8;
const KINDS = ['all', 'message', 'arena'] as const;

const VERDICTS = {
  a_better: 'aBetter',
  b_better: 'bBetter',
  tie: 'tie',
  both_bad: 'bothBad',
} as const;

/** What people said of the replies, newest first: the ratings and the
 * comparisons behind the figures above. */
export function RecentRatings({ query }: { query: MetricsReadArgs }) {
  const { t } = useT('metrics');
  const [kind, setKind] = useState<(typeof KINDS)[number]>('all');
  const [commented, setCommented] = useState(false);
  const recent = useCachedPaginatedQuery(
    'feedback/queries:listRecentFeedback',
    { ...query, kind, withCommentOnly: commented },
    { initialNumItems: DEFAULT_LIST_PAGE_SIZE },
  );
  const [all, setAll] = useState(false);
  const rows = all ? recent.results : recent.results.slice(0, SHOWN);
  const hidden = rows.length < recent.results.length;
  const loading = recent.status === 'LoadingFirstPage';
  return (
    <section className="@container flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-2 @xl:flex-row @xl:items-center @xl:justify-between">
        <h3 className="text-foreground text-base font-semibold">
          {t('chats.recentRatings.title')}
        </h3>
        <div className="flex items-center gap-3">
          <MetricsSwitch
            label={t('chats.recentRatings.kind')}
            value={kind}
            options={KINDS.map((value) => ({
              value,
              label: t(`chats.recentRatings.kinds.${value}`),
            }))}
            onValueChange={setKind}
          />
          <label className="flex shrink-0 items-center gap-2 text-sm">
            <Switch
              checked={commented}
              onCheckedChange={setCommented}
              aria-label={t('chats.recentRatings.commented')}
            />
            {t('chats.recentRatings.commented')}
          </label>
        </div>
      </div>
      {recent.error !== null && (
        <CatalogLoadError
          message={[t('errors.load'), failureDetail(recent.error)]
            .filter(Boolean)
            .join(' ')}
          onRetry={recent.retry}
          isRetrying={recent.isRetrying}
        />
      )}
      {loading ? (
        <Skeletonize loading>
          <ul className="border-border divide-border divide-y rounded-lg border">
            {[0, 1, 2].map((row) => (
              <li key={row} className="p-4">
                <SkeletonText lines={2} />
              </li>
            ))}
          </ul>
        </Skeletonize>
      ) : recent.results.length === 0 ? (
        recent.error === null && (
          <div className="border-border rounded-lg border p-6">
            <EmptyState
              icon={ThumbsUp}
              title={t('chats.ratings.emptyTitle')}
              description={t('chats.ratings.emptyDescription')}
            />
          </div>
        )
      ) : (
        <ul className="border-border divide-border divide-y rounded-lg border">
          {rows.map((rating) => (
            <RatingRow key={rating._id} rating={rating} />
          ))}
        </ul>
      )}
      {(hidden ||
        recent.status === 'CanLoadMore' ||
        recent.status === 'LoadingMore') && (
        <Button
          variant="secondary"
          size="sm"
          className="self-center"
          isLoading={recent.status === 'LoadingMore'}
          onClick={() =>
            hidden ? setAll(true) : recent.loadMore(DEFAULT_LIST_PAGE_SIZE)
          }
        >
          {t('table.more')}
        </Button>
      )}
    </section>
  );
}

function RatingRow({ rating }: { rating: Rating }) {
  const { t } = useT('metrics');
  const { t: tChat } = useT('chat');
  const { formatDate } = useFormatDate();
  const Icon = rating.isArena
    ? Scale
    : rating.rating === 'positive'
      ? ThumbsUp
      : ThumbsDown;
  const said = rating.isArena
    ? rating.arenaVerdict === null
      ? t('chats.recentRatings.kinds.arena')
      : tChat(`arena.${VERDICTS[rating.arenaVerdict]}`)
    : t(
        rating.rating === 'positive'
          ? 'chats.recentRatings.helpful'
          : 'chats.recentRatings.notHelpful',
      );
  const about = [
    rating.userDisplayName,
    rating.isArena
      ? [rating.arenaModelA, rating.arenaModelB].filter(Boolean).join(' / ')
      : rating.model,
    rating.agentSlug === null ? null : assistantName({ t }, rating.agentSlug),
    formatDate(new Date(rating.createdAt), 'relative'),
  ].filter(Boolean);
  return (
    <li className="flex gap-3 p-4">
      <Icon
        className={
          rating.isArena
            ? 'text-muted-foreground mt-0.5 size-4 shrink-0'
            : rating.rating === 'positive'
              ? 'text-chart-success mt-0.5 size-4 shrink-0'
              : 'text-chart-failure mt-0.5 size-4 shrink-0'
        }
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Text as="p" variant="label" className="text-sm">
          {said}
        </Text>
        {rating.comment !== null && <Comment rating={rating} />}
        <Text as="p" variant="muted" className="text-xs break-words">
          {about.join(' · ')}
        </Text>
      </div>
    </li>
  );
}

/** A long comment comes cut short; the rest is read once somebody opens it. */
function Comment({ rating }: { rating: Rating }) {
  const [open, setOpen] = useState(false);
  const { data } = useBackendQuery(
    'feedback/queries:getFeedbackComment',
    open && rating.commentTruncated ? { feedbackId: rating._id } : 'skip',
  );
  return (
    <ReadMore lines={3} onExpandedChange={setOpen}>
      <p className="text-sm break-words whitespace-pre-wrap">
        {data?.comment ?? rating.comment}
      </p>
    </ReadMore>
  );
}
