/**
 * `feedback` — the wire contract for the backend calls the app makes into this
 * family: one entry per function name, carrying its argument and response
 * shapes. Materialized from the shapes the app consumed at the Convex
 * retirement, so the hook wrappers stay fully typed with no generated
 * `_generated/api` behind them; the adapter rows in `../feedback.ts` are what
 * actually serve them.
 */

import type { MetricsReadArgs } from './metrics';

export interface FeedbackContract {
  'feedback/queries:getFeedbackComment': {
    kind: 'query';
    args: { feedbackId: string };
    returns: { comment: null | string };
  };
  'feedback/queries:listRecentFeedback': {
    kind: 'query';
    args: MetricsReadArgs & {
      kind?: 'arena' | 'message' | 'all';
      withCommentOnly?: boolean;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    };
    returns: {
      page: Array<{
        _id: string;
        threadId: string;
        messageId: string;
        userId: string;
        userDisplayName: string;
        rating: 'positive' | 'negative';
        comment: null | string;
        commentTruncated: boolean;
        agentSlug: null | string;
        model: null | string;
        provider: null | string;
        arenaVerdict: null | 'a_better' | 'b_better' | 'tie' | 'both_bad';
        arenaModelA: null | string;
        arenaModelB: null | string;
        isArena: boolean;
        createdAt: number;
      }>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    };
  };
  'feedback/queries:listThreadFeedback': {
    kind: 'query';
    args: { organizationId: string; threadId: string };
    returns: Array<{
      messageId: string;
      rating: 'positive' | 'negative';
      comment: undefined | string;
    }>;
  };
}
