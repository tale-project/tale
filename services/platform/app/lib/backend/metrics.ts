/**
 * The metrics pages over the 0.5 backend: one address per page, all of them
 * for whole UTC days (`from`, `to`) and narrowed by the same facets. Every
 * read is a point-in-time sum the server works out, keyed by the days and the
 * filter; the list of recent ratings is the one paginated lane (`ts|id`
 * keyset, server envelope pass-through).
 */

import type { ReturnsOf } from '@/app/lib/backend/contract';
import { METRICS_FACETS } from '@/lib/shared/metrics-filter';

import type { AdapterContext, PaginatedAdapter, ReadAdapter } from './adapters';
import { backendFetch } from './api-client';
import { backendKey } from './query-keys';

function orgOf(
  args: Record<string, unknown>,
  ctx: AdapterContext,
): string | undefined {
  const fromArgs = args.organizationId;
  if (typeof fromArgs === 'string' && fromArgs.length > 0) return fromArgs;
  return ctx.organizationId;
}

const QUERY_KEYS = ['from', 'to', ...METRICS_FACETS] as const;

/** The days and the filter as a query string, in one steady order: the same
 * question is one address and one cache entry. */
export function metricsQueryString(args: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const key of QUERY_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value !== '') query.set(key, value);
  }
  return query.toString();
}

/**
 * One page's read. `under` is the key it is filed under: the chats and the
 * usage are read again when the page is opened, while what moves on the board
 * or in an automation's run refreshes the figures the hint is about.
 */
function pageRead<Result>(
  path: string,
  under: readonly [string, ...string[]],
): ReadAdapter {
  return (args, ctx) => {
    const orgId = orgOf(args, ctx);
    if (orgId === undefined) return null;
    const query = metricsQueryString(args);
    const [family, ...rest] = under;
    return {
      queryKey: backendKey(orgId, family, ...rest, query),
      queryFn: () =>
        backendFetch<Result>(`/metrics/${path}?${query}`, { orgId }),
    };
  };
}

function splitCursor(cursor: string | null): { ts: string; id: string } | null {
  if (cursor === null || cursor === '') return null;
  const at = cursor.indexOf('|');
  if (at <= 0) return null;
  return { ts: cursor.slice(0, at), id: cursor.slice(at + 1) };
}

export const metricsReadAdapters: Record<string, ReadAdapter> = {
  'metrics/queries:getUsage': pageRead<ReturnsOf<'metrics/queries:getUsage'>>(
    'usage',
    ['metrics', 'usage'],
  ),
  'metrics/queries:getChats': pageRead<ReturnsOf<'metrics/queries:getChats'>>(
    'chats',
    ['metrics', 'chats'],
  ),
  'metrics/queries:getRuns': pageRead<ReturnsOf<'metrics/queries:getRuns'>>(
    'runs',
    ['automation_run', 'metrics'],
  ),
  'metrics/queries:getProjects': pageRead<
    ReturnsOf<'metrics/queries:getProjects'>
  >('projects', ['task', 'metrics', 'all']),
  'metrics/queries:getOptions': pageRead<
    ReturnsOf<'metrics/queries:getOptions'>
  >('options', ['metrics', 'options']),
  'metrics/queries:getProject': (args, ctx) => {
    const { projectId } = args;
    if (typeof projectId !== 'string' || projectId === '') return null;
    return pageRead<ReturnsOf<'metrics/queries:getProject'>>(
      `projects/${encodeURIComponent(projectId)}`,
      ['task', 'metrics', projectId],
    )(args, ctx);
  },
  'feedback/queries:getFeedbackComment': (args, ctx) => {
    const orgId = orgOf(args, ctx);
    const feedbackId = args.feedbackId;
    if (orgId === undefined || typeof feedbackId !== 'string') return null;
    return {
      queryKey: backendKey(orgId, 'metrics', 'feedback-comment', feedbackId),
      queryFn: () =>
        backendFetch<ReturnsOf<'feedback/queries:getFeedbackComment'>>(
          `/feedback/recent/${encodeURIComponent(feedbackId)}/comment`,
          { orgId },
        ),
    };
  },
};

interface PageEnvelope {
  page: unknown[];
  isDone: boolean;
  continueCursor: string;
}

export const metricsPaginatedAdapters: Record<string, PaginatedAdapter> = {
  'feedback/queries:listRecentFeedback': (args, ctx) => {
    const orgId = orgOf(args, ctx);
    if (orgId === undefined) return null;
    const kind = typeof args.kind === 'string' ? args.kind : 'all';
    const commented = args.withCommentOnly === true;
    const query = metricsQueryString(args);
    return {
      queryKey: backendKey(
        orgId,
        'metrics',
        'feedback-recent',
        query,
        kind,
        String(commented),
      ),
      fetchPage: (cursor, numItems) => {
        const split = splitCursor(cursor);
        return backendFetch<PageEnvelope>(
          `/feedback/recent?${query}&kind=${kind}&limit=${numItems}${commented ? '&withCommentOnly=true' : ''}${split !== null ? `&cursorTs=${encodeURIComponent(split.ts)}&cursorId=${encodeURIComponent(split.id)}` : ''}`,
          { orgId },
        );
      },
    };
  },
};
