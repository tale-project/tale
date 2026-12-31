import { transactSerializable } from '@tale/shared/db/serializable';
import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';

import type { Auth } from '../../auth/auth.ts';
import { isAdminRole } from '../../auth/membership.ts';
import { requireOrgMember, type OrgEnv } from '../../auth/org.ts';
import { requireSession } from '../../auth/session.ts';
import { invalidBodyResponse } from '../../lib/invalid-body-response.ts';
import { readPageQuery } from '../metrics/query.ts';
import {
  FeedbackError,
  listMyThreadFeedback,
  removeMessageFeedback,
  submitMessageFeedback,
  listRecentFeedbackPage,
  getFeedbackComment,
} from './service.ts';

/**
 * A vote carries NO client metadata: the one-vote-per-(message, user) upsert
 * is arbitrated by the partial unique index `WHERE metadata IS NULL`, and the
 * `metadata.arenaVerdict` rows the analytics count as arena results are
 * written by the arena settle lane alone (`domains/chat/arena.ts`). Anything
 * else a client sends under `metadata` is dropped here, never stored. The
 * vote's attribution (`agentSlug`, `model`, `provider`) is not the client's
 * to say either: the service derives it from the message, and the keys an
 * older client still sends are stripped with the rest of the unknown body.
 */
const submitSchema = z.object({
  threadId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
  rating: z.enum(['positive', 'negative']),
  comment: z.string().max(5000).optional(),
});

/** /api/app/feedback — thumbs on assistant messages, and the chats page's
 * list of recent ratings (`/recent`). */
export function createFeedbackRoutes(deps: {
  sql: Sql;
  auth: Auth;
}): Hono<OrgEnv> {
  const app = new Hono<OrgEnv>();
  app.use(requireSession(deps.auth), requireOrgMember(deps.sql));

  const scopeOf = (c: Context<OrgEnv>) => ({
    organizationId: c.get('orgId'),
    userId: c.get('sessionBundle').user.id,
  });

  app.post('/', async (c) => {
    const body = submitSchema.safeParse(await c.req.json());
    if (!body.success) {
      return invalidBodyResponse(c, body.error);
    }
    const scope = scopeOf(c);
    try {
      await transactSerializable(deps.sql, (tx) =>
        submitMessageFeedback(tx, scope, body.data),
      );
    } catch (error) {
      // A message outside the caller's reach — another organization's, a
      // thread that is not theirs, or none at all — is one opaque refusal.
      if (error instanceof FeedbackError) {
        return c.json({ error: error.code }, error.status);
      }
      throw error;
    }
    return c.json({ ok: true });
  });

  app.delete('/:messageId', async (c) => {
    const scope = scopeOf(c);
    await transactSerializable(deps.sql, (tx) =>
      removeMessageFeedback(tx, scope, c.req.param('messageId')),
    );
    return c.json({ ok: true });
  });

  app.get('/thread/:threadId', async (c) => {
    return c.json({
      feedback: await listMyThreadFeedback(
        deps.sql,
        scopeOf(c),
        c.req.param('threadId'),
      ),
    });
  });

  /** Full comment for an expanded metrics-page feedback row. */
  app.get('/recent/:feedbackId/comment', async (c) => {
    if (!isAdminRole(c.get('orgMember').role)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const comment = await getFeedbackComment(
      deps.sql,
      c.get('orgId'),
      c.req.param('feedbackId'),
    );
    if (comment === undefined) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ comment });
  });

  /** One page of the ratings behind the chats page's figures. */
  app.get('/recent', async (c) => {
    if (!isAdminRole(c.get('orgMember').role)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const query = readPageQuery(c);
    if (query instanceof Response) return query;
    const kindRaw = c.req.query('kind');
    const kind =
      kindRaw === 'all' || kindRaw === 'message' || kindRaw === 'arena'
        ? kindRaw
        : undefined;
    const cursorTs = Number(c.req.query('cursorTs') ?? Number.NaN);
    const cursorId = c.req.query('cursorId');
    const limitRaw = Number(c.req.query('limit') ?? '25');
    return c.json(
      await listRecentFeedbackPage(deps.sql, c.get('orgId'), {
        ...query,
        numItems: Number.isFinite(limitRaw) ? limitRaw : 25,
        cursor:
          Number.isFinite(cursorTs) && cursorId !== undefined
            ? { ts: cursorTs, id: cursorId }
            : null,
        ...(kind !== undefined ? { kind } : {}),
        ...(c.req.query('withCommentOnly') === 'true'
          ? { withCommentOnly: true }
          : {}),
      }),
    );
  });

  return app;
}
