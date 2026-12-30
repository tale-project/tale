import type { MetricsRange } from '@tale/ui/metrics/metrics-range';
import type { Sql, TransactionSql } from 'postgres';

import { ARENA_VERDICTS } from '../../../lib/shared/arena.ts';
import type { MetricsFilter } from '../../../lib/shared/metrics-filter.ts';
import { loadOwnedThread, loadProjectSharedThread } from '../chat/threads.ts';
import {
  chatAssistant,
  facetValues,
  peopleOf,
  scanWindow,
} from '../metrics/scope.ts';

/**
 * Message feedback — thumbs up/down on assistant messages, one row per
 * (message, user), upsert-on-revote. Every active member may read and write
 * (the one table the 0.4 matrix opens to `member` writes). A vote row never
 * carries metadata — that column belongs to the arena settle lane's verdict
 * rows (`domains/chat/arena.ts`), and its NULL-ness is what the vote's
 * partial unique index keys on.
 */

export class FeedbackError extends Error {
  readonly code: string;
  readonly status: 404;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FeedbackError';
    this.code = code;
    this.status = 404;
  }
}

export interface FeedbackScope {
  organizationId: string;
  userId: string;
}

/** What the vote is ABOUT, read off the message itself: the model and
 * provider that answered, and the assistant the thread runs under (NULL for
 * a plain chat, which the metrics count for the workspace's assistant). */
export interface MessageAttribution {
  model: string | null;
  provider: string | null;
  agentSlug: string | null;
}

/**
 * A vote lands only on a message the caller can READ: it exists in the
 * caller's organization, inside the thread the client named, and that thread
 * is the caller's own or one its owner shared with a project the caller can
 * read — the same two grants the chat surface reads through. Anything else
 * is one opaque "not found": the ids are client-supplied, and the answer must
 * not confirm that a foreign message exists. The same read hands back the
 * message's attribution, so the vote records what the server knows rather
 * than what a client claims.
 */
async function assertVotableMessage(
  tx: TransactionSql,
  scope: FeedbackScope,
  threadId: string,
  messageId: string,
): Promise<MessageAttribution> {
  const refuse = (): FeedbackError =>
    new FeedbackError('MESSAGE_NOT_FOUND', 'Message not found.');
  const rows = await tx<
    {
      id: string;
      model: string | null;
      provider: string | null;
      agentSlug: string | null;
    }[]
  >`
    SELECT m.id, m.model, m.provider_slug AS provider,
           tm.agent_slug AS "agentSlug"
    FROM app.messages m
    LEFT JOIN app.thread_metadata tm
      ON tm.thread_id = m.thread_id AND tm.org_id = m.org_id
    WHERE m.id = ${messageId} AND m.thread_id = ${threadId}
      AND m.org_id = ${scope.organizationId}
    LIMIT 1
  `;
  const message = rows[0];
  if (message === undefined) throw refuse();
  const attribution: MessageAttribution = {
    model: message.model ?? null,
    provider: message.provider ?? null,
    agentSlug: message.agentSlug ?? null,
  };
  const owned = await loadOwnedThread(
    tx,
    scope.organizationId,
    scope.userId,
    threadId,
  );
  if (owned !== null) return attribution;
  const shared = await loadProjectSharedThread(
    tx,
    scope.organizationId,
    scope.userId,
    threadId,
  );
  if (shared === null) throw refuse();
  return attribution;
}

/** A vote names the message and the rating; its attribution (model,
 * provider, assistant) is derived from the message, never client-supplied. */
export interface SubmitFeedbackArgs {
  threadId: string;
  messageId: string;
  rating: 'positive' | 'negative';
  comment?: string;
}

export async function submitMessageFeedback(
  tx: TransactionSql,
  scope: FeedbackScope,
  args: SubmitFeedbackArgs,
): Promise<void> {
  const attribution = await assertVotableMessage(
    tx,
    scope,
    args.threadId,
    args.messageId,
  );
  const now = Date.now();
  // `metadata` is written NULL unconditionally: it is the vote's upsert key
  // (the partial unique index is `WHERE metadata IS NULL`), so a value here
  // would fork the key and let one member stack rows for one message. A
  // re-vote refreshes the attribution too: a message settles its model and
  // provider after the stream, so the second vote may know more than the
  // first.
  await tx`
    INSERT INTO app.message_feedback (
      org_id, thread_id, message_id, user_id, rating, comment, metadata,
      agent_slug, model, provider, created_at_ms
    ) VALUES (
      ${scope.organizationId}, ${args.threadId}, ${args.messageId},
      ${scope.userId}, ${args.rating}, ${args.comment ?? null}, NULL,
      ${attribution.agentSlug}, ${attribution.model},
      ${attribution.provider}, ${now}
    )
    ON CONFLICT (message_id, user_id) WHERE metadata IS NULL DO UPDATE SET
      rating = ${args.rating},
      comment = ${args.comment ?? null},
      agent_slug = coalesce(EXCLUDED.agent_slug, app.message_feedback.agent_slug),
      model = coalesce(EXCLUDED.model, app.message_feedback.model),
      provider = coalesce(EXCLUDED.provider, app.message_feedback.provider),
      created_at_ms = ${now}
  `;
}

export async function removeMessageFeedback(
  tx: TransactionSql,
  scope: FeedbackScope,
  messageId: string,
): Promise<void> {
  await tx`
    DELETE FROM app.message_feedback
    WHERE message_id = ${messageId} AND user_id = ${scope.userId}
      AND org_id = ${scope.organizationId}
  `;
}

/** The caller's OWN ratings across one thread (the toolbar's latch read —
 * the 0.4 `listThreadFeedback` shape). */
export async function listMyThreadFeedback(
  sql: Sql,
  scope: FeedbackScope,
  threadId: string,
): Promise<
  { messageId: string; rating: 'positive' | 'negative'; comment?: string }[]
> {
  const rows = await sql<
    {
      messageId: string;
      rating: 'positive' | 'negative';
      comment: string | null;
    }[]
  >`
    SELECT message_id AS "messageId", rating, comment
    FROM app.message_feedback
    WHERE thread_id = ${threadId} AND user_id = ${scope.userId}
      AND org_id = ${scope.organizationId}
  `;
  return rows.map((row) =>
    Object.assign(
      { messageId: row.messageId, rating: row.rating },
      row.comment !== null ? { comment: row.comment } : {},
    ),
  );
}

// --------------------------------------------------------- recent ratings

const COMMENT_PROJECTION_MAX = 500;

interface FeedbackFoldRow {
  id: string;
  threadId: string;
  messageId: string;
  userId: string;
  rating: 'positive' | 'negative';
  comment: string | null;
  metadata: Record<string, unknown> | null;
  agentSlug: string | null;
  model: string | null;
  provider: string | null;
  createdAt: number;
}

export async function getFeedbackComment(
  sql: Sql,
  organizationId: string,
  feedbackId: string,
): Promise<string | null | undefined> {
  const rows = await sql<{ comment: string | null }[]>`
    SELECT comment
    FROM app.message_feedback
    WHERE id = ${feedbackId} AND org_id = ${organizationId}
      AND lifecycle_status IS DISTINCT FROM 'trashed'
  `;
  return rows[0] === undefined ? undefined : rows[0].comment;
}

/**
 * The ratings and comparisons behind the chats page's figures, newest first:
 * the same days, narrowed the same way (`domains/metrics/chats.ts`), one
 * keyset page at a time.
 */
export async function listRecentFeedbackPage(
  sql: Sql,
  organizationId: string,
  args: {
    range: MetricsRange;
    filter?: MetricsFilter;
    numItems: number;
    cursor: { ts: number; id: string } | null;
    kind?: 'all' | 'message' | 'arena';
    withCommentOnly?: boolean;
  },
): Promise<{ page: unknown[]; isDone: boolean; continueCursor: string }> {
  const { start, end } = scanWindow(args.range);
  const filter = args.filter ?? {};
  const people = await peopleOf(sql, organizationId, filter);
  const [projects, agents, providers, models] = (
    ['project', 'agent', 'provider', 'model'] as const
  ).map((facet) => facetValues(filter, facet));
  const limit = Math.min(Math.max(1, args.numItems), 100);
  const assistant = chatAssistant(sql, sql`f.agent_slug`);
  const rows = await sql<FeedbackFoldRow[]>`
    SELECT f.id, f.thread_id AS "threadId", f.message_id AS "messageId",
           f.user_id AS "userId", f.rating, f.comment, f.metadata,
           coalesce(agent.name, ${assistant}) AS "agentSlug",
           f.model, f.provider, f.created_at_ms::float8 AS "createdAt"
    FROM app.message_feedback f
    LEFT JOIN app.thread_metadata tm
      ON tm.thread_id = f.thread_id AND tm.org_id = f.org_id
    LEFT JOIN app.project_agents agent
      ON agent.id = tm.chat_agent_id AND agent.org_id = f.org_id
    WHERE f.org_id = ${organizationId}
      AND f.lifecycle_status IS DISTINCT FROM 'trashed'
      AND f.created_at_ms >= ${start} AND f.created_at_ms < ${end}
      AND (${people}::text[] IS NULL
        OR coalesce(tm.user_id, f.user_id) = ANY(${people}::text[]))
      AND (${projects}::text[] IS NULL
        OR tm.project_id = ANY(${projects}::text[]))
      AND (${agents}::text[] IS NULL
        OR ${assistant} = ANY(${agents}::text[]))
      AND (${providers}::text[] IS NULL
        OR f.provider = ANY(${providers}::text[]))
      AND (${models}::text[] IS NULL OR f.model = ANY(${models}::text[])
        OR f.metadata ->> 'modelA' = ANY(${models}::text[])
        OR f.metadata ->> 'modelB' = ANY(${models}::text[]))
      AND (NOT ${args.withCommentOnly === true}::boolean OR NULLIF(f.comment, '') IS NOT NULL)
      AND (${args.kind ?? 'all'} = 'all'
        OR (f.metadata ->> 'arenaVerdict' IS NOT NULL)
          = (${args.kind ?? 'all'} = 'arena'))
      AND (${args.cursor?.ts ?? null}::bigint IS NULL
        OR (f.created_at_ms, f.id) < (${args.cursor?.ts ?? null}, ${args.cursor?.id ?? null}))
    ORDER BY f.created_at_ms DESC, f.id DESC
    LIMIT ${limit + 1}
  `;
  const pageRows = rows.slice(0, limit);
  const isDone = rows.length <= limit;

  const userIds = [...new Set(pageRows.map((row) => row.userId))];
  const users =
    userIds.length === 0
      ? []
      : await sql<{ id: string; name: string | null }[]>`
          SELECT "id", "name" FROM "user" WHERE "id" = ANY(${userIds})
        `;
  const nameOf = new Map(users.map((user) => [user.id, user.name] as const));

  const items = pageRows.map((row) => {
    const verdictRaw = row.metadata?.arenaVerdict;
    const arenaVerdict =
      ARENA_VERDICTS.find((verdict) => verdict === verdictRaw) ?? null;
    const modelA = row.metadata?.modelA;
    const modelB = row.metadata?.modelB;
    return {
      _id: row.id,
      threadId: row.threadId,
      messageId: row.messageId,
      userId: row.userId,
      userDisplayName: nameOf.get(row.userId) ?? row.userId,
      rating: row.rating,
      commentTruncated: (row.comment?.length ?? 0) > COMMENT_PROJECTION_MAX,
      comment: row.comment
        ? row.comment.length > COMMENT_PROJECTION_MAX
          ? row.comment.slice(0, COMMENT_PROJECTION_MAX) + '…'
          : row.comment
        : null,
      agentSlug: row.agentSlug,
      model: row.model,
      provider: row.provider,
      arenaVerdict,
      arenaModelA: typeof modelA === 'string' ? modelA : null,
      arenaModelB: typeof modelB === 'string' ? modelB : null,
      isArena: row.metadata?.arenaVerdict !== undefined,
      createdAt: row.createdAt,
    };
  });

  const last = pageRows.at(-1);
  return {
    page: items,
    isDone,
    continueCursor:
      isDone || last === undefined ? '' : `${last.createdAt}|${last.id}`,
  };
}
