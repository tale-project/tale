import { randomUUID } from 'node:crypto';

import { Hono, type Context } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';

import { EFFORT_LEVELS } from '../../lib/chat/effort.ts';
import {
  TURN_FINISH_REASONS,
  type TurnFinishReason,
} from '../../lib/chat/types.ts';
import { decodeChatError } from '../../lib/shared/chat-errors.ts';
import {
  MODEL_TOOLS_UNSUPPORTED_CODE,
  modelToolsRefusal,
} from '../../lib/shared/providers/chat_turn_models.ts';
import { localeTagSchema } from '../../lib/shared/utils/locale-tag.ts';
import { isRecord } from '../../lib/utils/type-utils.ts';
import { servedByDirectCredential } from '../core/chat/composer.ts';
import {
  assertChatTurnBudget,
  ChatBudgetExceededError,
} from '../domains/chat/budget-admission.ts';
import { listComposerModels } from '../domains/chat/composer.ts';
import {
  claimSendIdempotency,
  rememberAcceptedSend,
  sendIdempotencyRequestHash,
  sendIdempotencyScopeKey,
} from '../domains/chat/send-idempotency.ts';
import {
  ChatThreadError,
  createThread,
  MAX_THREAD_TITLE_CHARS,
  renameThread,
  setThreadArchived,
  stampCancelRequest,
  stampQueuedCancelRequest,
  trashThread,
} from '../domains/chat/threads.ts';
import { resolveModelGovernanceForUser } from '../domains/governance/service.ts';
import { addJobInTx } from '../jobs/enqueue.ts';
import {
  chargeLane,
  domainErrorResponse,
  formatKeysetCursor,
  loadRestProject,
  mintCursor,
  nonBlank,
  noQuery,
  notFound,
  PAGE_QUERY,
  parseBody,
  readIdempotencyKey,
  readIntegerCursor,
  readKeysetCursor,
  readPageLimit,
  readQuery,
  restApiKeyId,
  restBudgetExceeded,
  type RestEnv,
  restProjectAuth,
} from './shared.ts';

/**
 * /api/v1 threads — the REST chat lane, direct turns only.
 *
 * A thread is USER-private: the API key resolves to one user, and these
 * endpoints see exactly that user's threads — another member's thread (and
 * every other organization's) reads as absent.
 * Unfiled threads live under `/threads`; a project-filed thread is only
 * reachable under `/projects/:id/threads`, with project access rechecked.
 *
 * `POST …/messages` answers 202: a direct turn streams for as long as the
 * model takes, which is not a request a client should hold open. The
 * accepted send re-gates and runs detached (`chat.api_turn`); the caller
 * polls `GET …/generation` until `idle` and reads the reply from
 * `GET …/messages`. The model is ALWAYS explicit on this surface — the
 * composer's Auto is a session-lane affordance with no wire form here.
 */

const MAX_MESSAGE = 100_000;
const MAX_MODEL_ID = 200;
/** The UTF-16 code units of one streamed field a poller already holds
 * (`since` for the text, `reasoningSince` for the reasoning) — the unit of
 * `String.length`, which is what `textLength` answers: a whole number,
 * bounded here so nothing else reaches the slice. */
const HELD_UNITS = z
  .string()
  .regex(/^\d{1,9}$/, 'must be a whole number of UTF-16 code units')
  .optional();

/** Where the slice of one streamed field starts for the `since` a poller
 * sent: `since` itself; 0 when it is past the field (the tail was reset at
 * a tool-round boundary — the offset tells the caller to start over); and
 * one unit lower when it would split a surrogate pair — the field is
 * UTF-16, an astral character (an emoji) is two units, and a slice opening
 * on the low half put an unpaired surrogate on the wire that the write side
 * of this door refuses as unstorable (2026-09-14 evaluation, h2). The one
 * reassembly rule `held = held.slice(0, offset) + text` covers the delta,
 * the reset and the snap alike. `textLength` never needs the snap: the
 * stored field is always well-formed (Postgres holds no lone surrogate), so
 * its end is a boundary. */
export function heldOffset(field: string, since: number): number {
  if (since > field.length) return 0;
  if (since > 0 && since < field.length) {
    const unit = field.charCodeAt(since);
    const before = field.charCodeAt(since - 1);
    if (
      unit >= 0xdc00 &&
      unit <= 0xdfff &&
      before >= 0xd800 &&
      before <= 0xdbff
    ) {
      return since - 1;
    }
  }
  return since;
}

/** The token usage a finished turn recorded, whitelisted to the counters
 * the turn writes, the catalog cost estimate it stamps beside them, and the
 * two flags a client bills by (`estimated`: the counts are the platform's
 * own guess; `stepLimitHit`: the tool loop spent its whole budget) — the
 * stored JSON is the pipeline's own record (timings, provider facts), and
 * the wire carries only what a client can bill against. */
function restMessageUsage(
  stored: unknown,
): Record<string, number | boolean> | null {
  if (!isRecord(stored)) return null;
  const usage: Record<string, number | boolean> = {};
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'reasoningTokens',
    'costEstimateCents',
  ]) {
    const value = stored[key];
    if (typeof value === 'number' && Number.isFinite(value)) usage[key] = value;
  }
  for (const key of ['estimated', 'stepLimitHit']) {
    if (stored[key] === true) usage[key] = true;
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

/** Why the turn stopped, lifted out of the stored usage record to the
 * message itself: a reply the output cap cut short settles `complete` —
 * this is the one field that says so. */
function restFinishReason(stored: unknown): TurnFinishReason | undefined {
  if (!isRecord(stored)) return undefined;
  const value = stored.finishReason;
  return typeof value === 'string' &&
    (TURN_FINISH_REASONS as readonly string[]).includes(value)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the includes check above
      (value as TurnFinishReason)
    : undefined;
}

/** What `GET /models` says about one model. */
interface RestModelView {
  id: string;
  label: string;
  providerSlug: string;
  providerLabel: string;
  contextWindow: number;
  maxOutputTokens?: number;
  capabilities: { tools: boolean; vision: boolean; reasoning: boolean };
  pricing?: { inputCentsPerMillion: number; outputCentsPerMillion: number };
  tags: readonly string[];
  default?: true;
}

interface RestThreadRow {
  id: string;
  title: string | null;
  kind: string;
  harness: string | null;
  projectId: string | null;
  archived: boolean;
  /** When the thread was archived; null while active (and for a thread
   * archived before the moment was recorded). */
  archivedAt: number | null;
  isShared: boolean | null;
  /** A generation row exists — the turn is running (one join, never a
   * query per row); null only from a reader that skipped the join. */
  generating: boolean | null;
  /** The accepted send is waiting for a worker (`GET …/generation` answers
   * `queued`); the id it will stream into rides `streamId`. */
  queuedSince: number | null;
  streamId: string | null;
  createdAt: number;
  updatedAt: number;
}

const REST_THREAD_COLUMNS = `
  t.id, t.title, tm.chat_type AS "kind",
  tm.harness, tm.project_id AS "projectId", tm.archived,
  tm.archived_at_ms::float8 AS "archivedAt",
  tm.is_shared AS "isShared", (g.thread_id IS NOT NULL) AS generating,
  tm.generation_queued_since_ms::float8 AS "queuedSince",
  tm.stream_id AS "streamId",
  t.created_at_ms::float8 AS "createdAt",
  t.updated_at_ms::float8 AS "updatedAt"
`;

/** The thread tables every REST read joins: the metadata sidecar and the
 * at-most-one generation row whose existence is the `generating` flag. */
const REST_THREAD_JOINS = `
  JOIN app.thread_metadata tm ON tm.thread_id = t.id
  LEFT JOIN app.generations g ON g.thread_id = t.id
`;

/** One `app.messages` row as every message read projects it. */
interface RestMessageRow {
  id: string;
  role: string;
  parts: unknown;
  text: string | null;
  sequence: number;
  stepOrder: number;
  model: string | null;
  providerSlug: string | null;
  blockedReason: string | null;
  error: string | null;
  status: string;
  usage: unknown;
  createdAt: number;
}

const REST_MESSAGE_COLUMNS = `
  id, role, parts, text, "order" AS sequence,
  step_order AS "stepOrder", model, provider_slug AS "providerSlug",
  blocked_reason AS "blockedReason", error, status, usage,
  created_at_ms::float8 AS "createdAt"
`;

/** The wire shape of one message — the list's rows and the by-id read
 * answer the same projection, so a client parses one thing. */
function messageView(row: RestMessageRow) {
  return {
    id: row.id,
    role: row.role,
    parts:
      row.parts ??
      (row.text !== null ? [{ type: 'text', text: row.text }] : []),
    sequence: row.sequence,
    // `pending` is the placeholder a running turn fills in — the row
    // GET …/generation names as messageId; the page is complete
    // without it being final.
    status: row.status,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.providerSlug !== null ? { providerSlug: row.providerSlug } : {}),
    ...(row.blockedReason !== null ? { blockedReason: row.blockedReason } : {}),
    ...(row.error !== null ? restMessageError(row.error) : {}),
    ...(restFinishReason(row.usage) !== undefined
      ? { finishReason: restFinishReason(row.usage) }
      : {}),
    ...(restMessageUsage(row.usage) !== null
      ? { usage: restMessageUsage(row.usage) }
      : {}),
    createdAt: row.createdAt,
  };
}

/**
 * A failed turn's stored `error` is the app's envelope (`TALE_ERR1 <header>`
 * + the raw sentence) that the chat UI decodes. The wire carries the
 * sentence, and the stable classification code beside it, never the
 * URL-encoded header a client cannot read.
 */
/** Thrown inside the send's transaction when the claim finds no row: the
 * throw is what rolls the transaction back (Hono never sees it). */
class TurnInProgress extends Error {
  constructor() {
    super('This conversation is already generating a response.');
    this.name = 'TurnInProgress';
  }
}

function restMessageError(stored: string): {
  error: string;
  errorCode?: string;
} {
  const info = decodeChatError(stored);
  return {
    error: info.raw ?? 'The turn failed.',
    ...(info.code !== undefined ? { errorCode: info.code } : {}),
  };
}

export function createThreadRestRoutes(deps: { sql: Sql }): Hono<RestEnv> {
  const app = new Hono<RestEnv>();

  /** The models this door advertises: the composer's servable set narrowed
   * to direct credentials — a subscription model only runs in a sandbox. A
   * send is checked against the SAME projection, so the caller is held to
   * exactly what `GET /models` told them. */
  const restModels = async (c: Context<RestEnv>) => {
    const { models, modelsWithoutTools } = await listComposerModels(deps.sql, {
      organizationId: c.get('organizationId'),
      userId: c.get('userId'),
    });
    return {
      models: models.filter(servedByDirectCredential),
      /** Not listed: a message always offers tools. Kept so that a send
       * naming one is refused by that reason. */
      withoutTools: modelsWithoutTools.filter(servedByDirectCredential),
    };
  };

  /** The 400 for a send that names a model without tools, or null. A model
   * another provider serves with tools is only refused on the provider that
   * was named. */
  const refuseModelWithoutTools = (
    c: Context<RestEnv>,
    listing: Awaited<ReturnType<typeof restModels>>,
    modelId: string,
    providerSlug: string | undefined,
  ): Response | null => {
    const named = (model: { id: string; providerSlug: string }) =>
      model.id === modelId &&
      (providerSlug === undefined || model.providerSlug === providerSlug);
    if (listing.models.some(named) || !listing.withoutTools.some(named)) {
      return null;
    }
    return c.json(
      {
        error: `${modelToolsRefusal(modelId)} GET /api/v1/models lists the models this key can send to.`,
        code: MODEL_TOOLS_UNSUPPORTED_CODE,
      },
      400,
    );
  };

  /** The listing carries what a client needs to CHOOSE — context window,
   * output cap, capabilities, price, tags — and marks the organization's
   * default pick for this key holder, so no caller has to keep a hand-made
   * table of model facts beside the id list. */
  /** The harnesses a project agent may run on — the managed lane's, as the
   * app's composer lists them: `harness` is the value `POST
   * …/projects/{id}/agents` takes, which had no discovery door and a
   * refusal that named nothing (2026-09-14 evaluation, h9). */
  const restHarnesses = async (c: Context<RestEnv>) => {
    const { harnesses } = await listComposerModels(deps.sql, {
      organizationId: c.get('organizationId'),
      userId: c.get('userId'),
    });
    return harnesses
      .map(({ harness, label }) => ({ harness, label }))
      .sort((a, b) => a.harness.localeCompare(b.harness));
  };

  app.get('/models', noQuery, async (c) => {
    try {
      const { models } = await restModels(c);
      const harnesses = await restHarnesses(c);
      const governance = await resolveModelGovernanceForUser(deps.sql, {
        organizationId: c.get('organizationId'),
        userId: c.get('userId'),
        supportedModels: [...new Set(models.map((model) => model.id))],
      });
      const preferred = governance.defaultModel;
      return c.json({
        harnesses,
        models: models.map((model) => {
          const view: RestModelView = {
            id: model.id,
            label: model.label,
            providerSlug: model.providerSlug,
            providerLabel: model.providerLabel,
            contextWindow: model.contextWindow,
            capabilities: {
              tools: model.tools,
              vision: model.vision === true,
              reasoning: model.reasoning !== undefined,
            },
            tags: model.tags,
          };
          if (model.maxOutputTokens !== undefined) {
            view.maxOutputTokens = model.maxOutputTokens;
          }
          if (model.pricing !== undefined) {
            // The documented pair only — the catalog's cache prices are
            // billing inputs, not part of this contract.
            view.pricing = {
              inputCentsPerMillion: model.pricing.inputCentsPerMillion,
              outputCentsPerMillion: model.pricing.outputCentsPerMillion,
            };
          }
          if (
            preferred !== undefined &&
            preferred.providerName === model.providerSlug &&
            preferred.modelId === model.id
          ) {
            view.default = true;
          }
          return view;
        }),
      });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  /** An explicit `providerSlug` is a choice, not a hint: the turn's own
   * resolution treats an unmatched provider as a preference and falls back
   * to whichever connector serves the model id — right for the composer,
   * which only offers real pairs, wrong for a machine caller that sent a
   * typo and got a reply from a provider it never named. Null when the pair
   * is one `GET /models` lists; otherwise the 400 naming what is wrong. */
  const refuseUnlistedProvider = (
    c: Context<RestEnv>,
    models: Awaited<ReturnType<typeof restModels>>['models'],
    modelId: string,
    providerSlug: string,
  ): Response | null => {
    if (!models.some((model) => model.providerSlug === providerSlug)) {
      return c.json(
        {
          error: `Unknown provider "${providerSlug}". GET /api/v1/models lists the providers this key can send to.`,
          code: 'CHAT_PROVIDER_UNKNOWN',
        },
        400,
      );
    }
    if (
      !models.some(
        (model) => model.providerSlug === providerSlug && model.id === modelId,
      )
    ) {
      return c.json(
        {
          error: `Provider "${providerSlug}" does not serve model "${modelId}". GET /api/v1/models lists each model with its provider.`,
          code: 'CHAT_MODEL_NOT_ON_PROVIDER',
        },
        400,
      );
    }
    return null;
  };

  /** The provider for a model named WITHOUT one — resolved here, at the
   * door, against the same listing: a model the list does not carry is a
   * 400 now, not a 202 whose turn fails minutes later through the message
   * channel; a model two providers serve needs the caller to pick one. */
  const resolveModelProvider = (
    c: Context<RestEnv>,
    models: Awaited<ReturnType<typeof restModels>>['models'],
    modelId: string,
  ): string | Response => {
    const providers = [
      ...new Set(
        models
          .filter((model) => model.id === modelId)
          .map((model) => model.providerSlug),
      ),
    ];
    const [only] = providers;
    if (only === undefined) {
      return c.json(
        {
          error: `Unknown model "${modelId}". GET /api/v1/models lists the models this key can send to.`,
          code: 'CHAT_MODEL_UNKNOWN',
        },
        400,
      );
    }
    if (providers.length > 1) {
      return c.json(
        {
          error: `Model "${modelId}" is served by more than one provider (${providers.join(', ')}); name one as providerSlug.`,
          code: 'CHAT_MODEL_AMBIGUOUS',
          data: { providers },
        },
        400,
      );
    }
    return only;
  };

  const threadView = (row: RestThreadRow) => ({
    id: row.id,
    ...(row.title !== null ? { title: row.title } : {}),
    kind: row.kind,
    ...(row.harness !== null ? { harness: row.harness } : {}),
    ...(row.projectId !== null ? { projectId: row.projectId } : {}),
    archived: row.archived,
    ...(row.archivedAt !== null && row.archivedAt !== undefined
      ? { archivedAt: row.archivedAt }
      : {}),
    ...(row.isShared !== null ? { isShared: row.isShared } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    generating: row.generating === true,
  });

  /** A turn is running (the generation row exists) or an accepted send is
   * still waiting for its worker (the 202's marker) — the one predicate the
   * delete refuses on, and the same one the send's claim encodes in SQL. */
  const isTurnPending = (thread: RestThreadRow): boolean =>
    thread.generating === true ||
    (thread.queuedSince !== null && thread.queuedSince !== undefined);

  /** The caller's thread by id as the REST projection, or null. */
  const loadRestThread = async (
    c: Context<RestEnv>,
    threadId: string,
    projectId: string | null,
  ): Promise<RestThreadRow | null> => {
    const rows = await deps.sql<RestThreadRow[]>`
      SELECT ${deps.sql.unsafe(REST_THREAD_COLUMNS)}
      FROM app.threads t
      ${deps.sql.unsafe(REST_THREAD_JOINS)}
      WHERE t.id = ${threadId} AND t.org_id = ${c.get('organizationId')}
        AND t.user_id = ${c.get('userId')} AND tm.status = 'active'
        AND tm.hidden IS NOT true
        AND tm.project_id IS NOT DISTINCT FROM ${projectId}
      LIMIT 1
    `;
    return rows[0] ?? null;
  };

  /** The newest assistant row — the one the last turn settled into — as
   * the idle poll names it. A poller compares its id with the 202's
   * `messageId`: equal means that turn is over, another means it has not
   * started. The stop that finds nothing running answers the same pair. */
  const newestAssistant = async (
    threadId: string,
  ): Promise<{ lastMessageId: string; lastStatus: string } | undefined> => {
    const rows = await deps.sql<{ id: string; status: string }[]>`
      SELECT id, status FROM app.messages
      WHERE thread_id = ${threadId} AND role = 'assistant'
      ORDER BY "order" DESC, step_order DESC
      LIMIT 1
    `;
    const last = rows[0];
    return last === undefined
      ? undefined
      : { lastMessageId: last.id, lastStatus: last.status };
  };

  // Both resources share the same chat behavior; the path fixes the scope
  // before listing, loading a transcript, or accepting a detached send.
  for (const scope of [
    { collection: '/threads', item: '/threads/:id', projectScoped: false },
    {
      collection: '/projects/:id/threads',
      item: '/projects/:id/threads/:threadId',
      projectScoped: true,
    },
  ]) {
    const projectIdFor = (c: Context<RestEnv>): string | null =>
      scope.projectScoped ? (c.req.param('id') ?? '') : null;
    const threadIdFor = (c: Context<RestEnv>): string =>
      c.req.param(scope.projectScoped ? 'threadId' : 'id') ?? '';

    if (scope.projectScoped) {
      const projectAccess = async (
        c: Context<RestEnv>,
        next: () => Promise<void>,
      ): Promise<Response | void> => {
        try {
          const auth = await restProjectAuth(deps.sql, c);
          // Chat belongs to its user: readable-project members may create
          // and send, without an editor seat. Archived projects only read.
          await loadRestProject(deps.sql, auth, c.req.param('id') ?? '', {
            active: c.req.method !== 'GET',
          });
        } catch (error) {
          return domainErrorResponse(c, error);
        }
        return next();
      };
      app.use(scope.collection, projectAccess);
      app.use(`${scope.collection}/*`, projectAccess);
    }

    /** The key holder's own threads, newest activity first, keyset-paginated
     * (`cursor` = the previous page's `<updatedAt>:<id>`). */
    app.get(scope.collection, async (c) => {
      const query = readQuery(c, PAGE_QUERY);
      if (query instanceof Response) return query;
      const projectId = projectIdFor(c);
      const threadList = `threads:${projectId ?? 'org'}`;
      const limit = readPageLimit(c, { fallback: 25, max: 100 });
      if (limit instanceof Response) return limit;
      const cursor = readKeysetCursor(c, threadList);
      if (cursor instanceof Response) return cursor;
      const cursorUpdatedAt = cursor?.at ?? null;
      const cursorId = cursor?.id ?? null;
      const rows = await deps.sql<RestThreadRow[]>`
      SELECT ${deps.sql.unsafe(REST_THREAD_COLUMNS)}
      FROM app.threads t
      ${deps.sql.unsafe(REST_THREAD_JOINS)}
      WHERE t.org_id = ${c.get('organizationId')}
        AND t.user_id = ${c.get('userId')}
        AND tm.status = 'active' AND tm.hidden IS NOT true
        AND tm.project_id IS NOT DISTINCT FROM ${projectId}
        AND (${cursorUpdatedAt}::bigint IS NULL
          OR t.updated_at_ms < ${cursorUpdatedAt}
          OR (t.updated_at_ms = ${cursorUpdatedAt} AND t.id < ${cursorId}))
      ORDER BY t.updated_at_ms DESC, t.id DESC
      LIMIT ${limit + 1}
    `;
      const page = rows.slice(0, limit);
      const isDone = rows.length <= limit;
      const last = page[page.length - 1];
      return c.json({
        page: page.map(threadView),
        isDone,
        continueCursor:
          isDone || !last
            ? ''
            : mintCursor(
                c,
                threadList,
                formatKeysetCursor(last.updatedAt, last.id),
              ),
      });
    });

    /** Start a thread. REST creates DIRECT threads: a sandbox thread needs a
     * harness and a session this surface cannot drive. */
    app.post(scope.collection, async (c) => {
      const body = await parseBody(
        c,
        z
          .object({
            // Trimmed and bounded like PATCH's rename and the assistant's own
            // naming — a thread could be created with a title its rename
            // then refused.
            title: nonBlank(MAX_THREAD_TITLE_CHARS).optional(),
          })
          .strict(),
        { optional: true },
      );
      if (body instanceof Response) return body;
      try {
        const projectId = projectIdFor(c);
        const threadId = await createThread(deps.sql, {
          organizationId: c.get('organizationId'),
          userId: c.get('userId'),
          kind: 'direct',
          ...(body.title !== undefined ? { title: body.title } : {}),
          // The API creates chats with the built-in assistant, also in a
          // project whose chats start with an agent in the app.
          ...(projectId !== null
            ? { projectId, requireActiveProject: true, chatAgentId: null }
            : {}),
        });
        // The created thread's own path — the request's collection URL
        // plus the id, whichever scope answered.
        return c.json({ id: threadId }, 201, {
          location: `${c.req.path}/${threadId}`,
        });
      } catch (error) {
        return domainErrorResponse(c, error);
      }
    });

    app.get(scope.item, noQuery, async (c) => {
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      return c.json(threadView(thread));
    });

    const restAuth = (c: Context<RestEnv>) => ({
      organizationId: c.get('organizationId'),
      userId: c.get('userId'),
      email: c.get('userEmail'),
    });

    /** Archive, restore or rename the thread — the app's own toggle and
     * rename, audited the same way. An archived thread stays readable and
     * refuses sends — so archiving refuses the pending turn the delete
     * refuses: the running turn would land its reply in the archived
     * thread, and a send still queued would be dropped by its job with no
     * row at all (2026-09-14 evaluation, h2). Restoring and renaming stay
     * open mid-turn. */
    app.patch(scope.item, async (c) => {
      const body = await parseBody(
        c,
        z
          .object({
            archived: z.boolean().optional(),
            title: nonBlank(MAX_THREAD_TITLE_CHARS).optional(),
          })
          .strict()
          .refine(
            (patch) =>
              patch.archived !== undefined || patch.title !== undefined,
            { message: 'send archived, title, or both' },
          ),
      );
      if (body instanceof Response) return body;
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      if (body.archived === true && isTurnPending(thread)) {
        return c.json(
          {
            error:
              'This conversation is generating a response; cancel the turn before archiving it.',
            code: 'CHAT_TURN_IN_PROGRESS',
          },
          409,
        );
      }
      // The archive state as the domain wrote it: the toggle answers the
      // stamp it recorded, so the echo and the next GET agree to the
      // millisecond (the door used to stamp a clock of its own).
      let archive = {
        archived: thread.archived,
        archivedAt: thread.archivedAt,
      };
      try {
        if (body.title !== undefined) {
          await renameThread(
            deps.sql,
            c.get('organizationId'),
            c.get('userId'),
            thread.id,
            body.title,
          );
        }
        if (body.archived !== undefined) {
          // The pre-check above is the fast path; the domain's own
          // predicate is the fence (a send accepted between the read and
          // the write answers 409 from the row lock, K2-1).
          const toggled = await setThreadArchived(
            deps.sql,
            restAuth(c),
            thread.id,
            body.archived,
            { refuseWhenTurnPending: true },
          );
          if (toggled === null)
            return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
          archive = toggled;
        }
      } catch (error) {
        return domainErrorResponse(c, error);
      }
      return c.json(
        threadView({
          ...thread,
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...archive,
        }),
      );
    });

    /** Delete the thread — the app's trash, with its grace window and
     * legal-hold check. A thread mid-turn is refused: cancel the turn
     * first. A send still queued (accepted, waiting for a worker) counts
     * as mid-turn too — its job would otherwise open a turn on a trashed
     * thread. */
    app.delete(scope.item, async (c) => {
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      if (isTurnPending(thread)) {
        return c.json(
          {
            error:
              'This conversation is generating a response; cancel the turn before deleting it.',
            code: 'CHAT_TURN_IN_PROGRESS',
          },
          409,
        );
      }
      try {
        // The domain's trash UPDATE carries the same fence as a predicate
        // (`CHAT_TURN_IN_PROGRESS` from the row lock, K2-1); a false here is
        // a thread that stopped being the caller's active one meanwhile.
        const trashed = await trashThread(deps.sql, restAuth(c), thread.id);
        if (!trashed) {
          return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
        }
      } catch (error) {
        return domainErrorResponse(c, error);
      }
      return c.body(null, 204);
    });

    /** The conversation in sequence order — oldest first, or newest first
     * with `order=desc` so the reply just paid for is on page one of a
     * long thread — cursor-paginated (`cursor` = the previous page's last
     * `order`, bound to the direction it was minted in). */
    app.get(`${scope.item}/messages`, async (c) => {
      const query = readQuery(c, {
        ...PAGE_QUERY,
        order: z.enum(['asc', 'desc']).optional(),
      });
      if (query instanceof Response) return query;
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      const limit = readPageLimit(c, { fallback: 25, max: 100 });
      if (limit instanceof Response) return limit;
      const descending = query.order === 'desc';
      // Only a stored message order fits this int4 cursor; anything else is
      // refused before it reaches Postgres's integer cast. The list name
      // carries the direction, so a cursor minted walking one way is not
      // one this walk answered.
      const messageList = `messages:${thread.id}:${descending ? 'desc' : 'asc'}`;
      const cursor = readIntegerCursor(c, messageList, {
        max: 2_147_483_647,
      });
      if (cursor instanceof Response) return cursor;
      const direction = deps.sql.unsafe(descending ? 'DESC' : 'ASC');
      const rows = await deps.sql<RestMessageRow[]>`
      SELECT ${deps.sql.unsafe(REST_MESSAGE_COLUMNS)}
      FROM app.messages
      WHERE thread_id = ${thread.id}
        AND (${cursor}::int IS NULL
          OR (${descending} AND "order" < ${cursor})
          OR (${!descending} AND "order" > ${cursor}))
      ORDER BY "order" ${direction}, step_order ${direction}
      LIMIT ${limit + 1}
    `;
      const page = rows.slice(0, limit);
      const isDone = rows.length <= limit;
      return c.json({
        page: page.map(messageView),
        isDone,
        continueCursor:
          isDone || page.at(-1) === undefined
            ? ''
            : mintCursor(c, messageList, String(page.at(-1)?.sequence)),
      });
    });

    /** One message by id — the reply the 202 named, read without walking
     * the transcript. */
    app.get(`${scope.item}/messages/:messageId`, noQuery, async (c) => {
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      const rows = await deps.sql<RestMessageRow[]>`
      SELECT ${deps.sql.unsafe(REST_MESSAGE_COLUMNS)}
      FROM app.messages
      WHERE thread_id = ${thread.id} AND id = ${c.req.param('messageId') ?? ''}
      LIMIT 1
    `;
      const row = rows[0];
      if (row === undefined)
        return notFound(c, 'Message not found', 'MESSAGE_NOT_FOUND');
      return c.json(messageView(row));
    });

    /** Poll the in-flight turn: `queued` while the accepted send waits for
     * a worker (the 202's marker), `streaming` while the generation row
     * exists — with the text and reasoning streamed so far, so a poller
     * sees progress (`since` = the UTF-16 code units already held, so a
     * long reply is not re-sent whole on every poll) — and `idle` once neither
     * is there, naming the newest assistant message and how it settled,
     * so a poller knows which turn ended without walking the transcript. */
    app.get(`${scope.item}/generation`, async (c) => {
      const query = readQuery(c, {
        since: HELD_UNITS,
        reasoningSince: HELD_UNITS,
      });
      if (query instanceof Response) return query;
      const since = query.since === undefined ? 0 : Number(query.since);
      const reasoningSince =
        query.reasoningSince === undefined ? 0 : Number(query.reasoningSince);
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      const rows = await deps.sql<
        {
          messageId: string | null;
          text: string | null;
          reasoning: string | null;
          cancelRequested: boolean | null;
          updatedAt: number | null;
        }[]
      >`
      SELECT message_id AS "messageId", text, reasoning,
             cancel_requested AS "cancelRequested",
             updated_at_ms::float8 AS "updatedAt"
      FROM app.generations
      WHERE thread_id = ${thread.id} LIMIT 1
    `;
      const generation = rows[0];
      if (generation === undefined) {
        if (thread.queuedSince !== null && thread.queuedSince !== undefined) {
          return c.json({
            status: 'queued',
            ...(thread.streamId !== null && thread.streamId !== undefined
              ? { messageId: thread.streamId }
              : {}),
          });
        }
        return c.json({
          status: 'idle',
          ...(await newestAssistant(thread.id)),
        });
      }
      // The delta: what arrived after the code units the caller holds. A
      // `since` past the current length means the tail was reset (a tool
      // round settled its text onto the parts) — answer from 0, and the
      // offset tells the caller where the slice starts; a `since` inside a
      // surrogate pair is snapped to the pair's start (`heldOffset`). The
      // reasoning stream is sliced by the same rule under `reasoningSince`:
      // it is reset together with the text, and re-sending it whole on
      // every poll made a long thinking turn quadratic on the wire.
      const fullText = generation.text ?? '';
      const textOffset = heldOffset(fullText, since);
      const fullReasoning = generation.reasoning ?? '';
      const reasoningOffset = heldOffset(fullReasoning, reasoningSince);
      return c.json({
        status: generation.messageId === null ? 'queued' : 'streaming',
        ...(generation.messageId !== null
          ? { messageId: generation.messageId }
          : {}),
        text: fullText.slice(textOffset),
        textOffset,
        textLength: fullText.length,
        reasoning: fullReasoning.slice(reasoningOffset),
        reasoningOffset,
        reasoningLength: fullReasoning.length,
        cancelRequested: generation.cancelRequested === true,
        ...(typeof generation.updatedAt === 'number'
          ? { updatedAt: generation.updatedAt }
          : {}),
      });
    });

    /** Cancel the running turn — the app's own stop: the turn reads the
     * flag at its next progress write and settles what it has. 202: the
     * stop is asked for, not yet done; poll until idle. A send still
     * queued (accepted, no worker yet) is stopped the same way: its job
     * settles the promised reply as `cancelled` without calling the model. */
    app.delete(`${scope.item}/generation`, async (c) => {
      const thread = await loadRestThread(c, threadIdFor(c), projectIdFor(c));
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      const rows = await deps.sql<{ messageId: string | null }[]>`
      UPDATE app.generations SET cancel_requested = true
      WHERE thread_id = ${thread.id} AND org_id = ${c.get('organizationId')}
      RETURNING message_id AS "messageId"
    `;
      const generation = rows[0];
      if (generation === undefined) {
        // No turn to flag. The queued send has only the 202's marker: the
        // stop is stamped for the reply it promised — while the marker
        // still stands, so a turn that opened meanwhile is not "cancelled"
        // after the fact — and the job reads the stamp before it opens.
        const queued = await stampQueuedCancelRequest(deps.sql, thread.id);
        if (queued !== null) {
          return c.json(
            {
              status: 'cancelling',
              ...(queued.messageId !== null
                ? { messageId: queued.messageId }
                : {}),
            },
            202,
          );
        }
        // Nothing runs and nothing waits. The 404 carries what the idle
        // poll would: a stop that lost the race against a fast model reads
        // the settled reply's id here instead of making a second call.
        return notFound(
          c,
          'No turn is running.',
          'CHAT_TURN_NOT_RUNNING',
          await newestAssistant(thread.id),
        );
      }
      await stampCancelRequest(deps.sql, thread.id, generation.messageId);
      return c.json(
        {
          status: 'cancelling',
          ...(generation.messageId !== null
            ? { messageId: generation.messageId }
            : {}),
        },
        202,
      );
    });

    /** Send a message and start the turn that answers it (202). */
    app.post(`${scope.item}/messages`, async (c) => {
      const body = await parseBody(
        c,
        z
          .object({
            // Trimmed before the length check: a blank prompt — whitespace
            // or invisible format characters only — is a mistake to name at
            // the door, not a turn to spend on.
            content: nonBlank(MAX_MESSAGE, { unit: 'UTF-16 code units' }),
            model: z
              .string({
                error: (issue) =>
                  issue.input === undefined
                    ? 'is required — GET /api/v1/models lists the models this key can send to'
                    : undefined,
              })
              .min(1)
              .max(MAX_MODEL_ID),
            providerSlug: z.string().min(1).max(MAX_MODEL_ID).optional(),
            // The reasoning-depth pick the app's composer offers, on the same
            // five-step scale; absent samples the model's default.
            reasoningEffort: z.enum(EFFORT_LEVELS).optional(),
            // The caller's reply ceiling for this turn — checked below
            // against the listed model's own, so a turn can be bounded.
            maxOutputTokens: z.number().int().min(1).optional(),
            locale: localeTagSchema.optional(),
          })
          .strict(),
      );
      if (body instanceof Response) return body;
      // The run-start door's reader: a blank key is no key, a key outside
      // printable ASCII is the 400 `INVALID_HEADER` — before the thread
      // is looked up, so nothing is claimed or queued for it.
      const idempotencyKey = readIdempotencyKey(c);
      if (idempotencyKey instanceof Response) return idempotencyKey;
      // The lane charge after the body and the header have passed the
      // door's own checks — a malformed send spends nothing, as on every
      // other starting-work door; this one charged first, so 39 bodies the
      // schema refused spent 39 of the 40 burst tokens (2026-09-14
      // evaluation, h8) — and before the thread is looked up.
      const limited = await chargeLane(deps.sql, c, 'rest:execute');
      if (limited) return limited;
      const projectId = projectIdFor(c);
      const thread = await loadRestThread(c, threadIdFor(c), projectId);
      if (thread === null)
        return notFound(c, 'Thread not found', 'THREAD_NOT_FOUND');
      // After the visibility gate — an invisible thread stays an opaque 404
      // whatever the body says — and before the thread's own state answers.
      // Either way the pair leaves here resolved: the provider the caller
      // named, checked, or the one the listing serves the model from.
      let providerSlug: string;
      let models: Awaited<ReturnType<typeof restModels>>['models'];
      try {
        const listing = await restModels(c);
        models = listing.models;
        const withoutTools = refuseModelWithoutTools(
          c,
          listing,
          body.model,
          body.providerSlug,
        );
        if (withoutTools) return withoutTools;
        if (body.providerSlug !== undefined) {
          const refusal = refuseUnlistedProvider(
            c,
            models,
            body.model,
            body.providerSlug,
          );
          if (refusal) return refusal;
          providerSlug = body.providerSlug;
        } else {
          const resolved = resolveModelProvider(c, models, body.model);
          if (resolved instanceof Response) return resolved;
          providerSlug = resolved;
        }
      } catch (error) {
        return domainErrorResponse(c, error);
      }
      // The caller's ceiling never exceeds the model's own: the listing is
      // the authority on what a reply may cost, and a cap above it would
      // silently mean the model's.
      const listed = models.find(
        (model) =>
          model.id === body.model && model.providerSlug === providerSlug,
      );
      const ceiling = listed?.maxOutputTokens;
      if (
        body.maxOutputTokens !== undefined &&
        ceiling !== undefined &&
        body.maxOutputTokens > ceiling
      ) {
        return c.json(
          {
            error: `invalid body: "maxOutputTokens" must be at most ${ceiling}, this model's own reply ceiling (GET /api/v1/models lists it)`,
            code: 'INVALID_BODY',
            data: {
              issues: [
                {
                  path: 'maxOutputTokens',
                  message: `must be at most ${ceiling}, this model's own reply ceiling`,
                },
              ],
            },
          },
          400,
        );
      }
      if (thread.archived) {
        return c.json(
          {
            error: 'This conversation is archived.',
            code: 'CHAT_THREAD_ARCHIVED',
          },
          409,
        );
      }
      if (thread.kind !== 'direct') {
        return c.json(
          {
            error:
              'This conversation runs a harness in a sandbox; it cannot be driven through the REST API.',
            code: 'CHAT_THREAD_NOT_DIRECT',
          },
          409,
        );
      }
      // The reply's id is minted HERE, before the turn exists, so the 202
      // can name it: a caller that loses the response finds its reply by
      // that id, and the poll answers `queued` (not `idle`) until the
      // worker opens the turn — both in one transaction with the job, so
      // the marker and the job that ends it can never disagree.
      //
      // At most one turn per thread, and the marker write IS the gate: one
      // conditional UPDATE that lands only while no send is queued and no
      // turn is running. Its row lock serialises concurrent senders — the
      // loser waits, re-reads the committed marker, and gets no row back.
      // A read-then-write used to accept a second send while the first was
      // still queued, overwriting its marker and the reply id it promised.
      // The loser's throw rolls the whole transaction back, so nothing it
      // claimed (the idempotency row included) outlives the refusal.
      const assistantMessageId = randomUUID();
      const accepted = {
        threadId: thread.id,
        status: 'accepted',
        model: body.model,
        providerSlug,
        messageId: assistantMessageId,
        poll:
          projectId === null
            ? `/api/v1/threads/${thread.id}/generation`
            : `/api/v1/projects/${projectId}/threads/${thread.id}/generation`,
      };
      // An `Idempotency-Key` names the send: its ledger row is claimed
      // FIRST, in this transaction, so a repeat waits on the row lock and
      // then answers the 202 the first attempt got — and a refusal below
      // (the thread mid-turn) rolls the claim back with everything else.
      const scopeKey =
        idempotencyKey === undefined
          ? undefined
          : sendIdempotencyScopeKey({
              projectId,
              threadId: thread.id,
              key: idempotencyKey,
            });
      // The key that authenticated the send: its own caps bind the turn,
      // and the worker books the turn's usage against it.
      const apiKeyId = restApiKeyId(c);
      let replay: Record<string, unknown> | undefined;
      try {
        await deps.sql.begin(async (tx) => {
          const now = Date.now();
          if (scopeKey !== undefined) {
            const claim = await claimSendIdempotency(tx, {
              organizationId: c.get('organizationId'),
              scopeKey,
              requestHash: sendIdempotencyRequestHash(body),
              threadId: thread.id,
              now,
            });
            if (claim.kind === 'replay') {
              replay = claim.response;
              return;
            }
          }
          // The claim lands only on the caller's ACTIVE, un-archived
          // thread: an archive or a trash committing between the read
          // above and this write held the same row lock and is seen here
          // — the accepted turn used to open on a thread that was gone
          // (2026-09-19 evaluation, K2-1).
          const claimed = await tx<{ threadId: string }[]>`
          UPDATE app.thread_metadata SET
            generation_queued_since_ms = ${now},
            stream_id = ${assistantMessageId}
          WHERE thread_id = ${thread.id}
            AND status = 'active' AND archived = false
            AND generation_queued_since_ms IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM app.generations WHERE thread_id = ${thread.id}
            )
          RETURNING thread_id AS "threadId"
        `;
          if (claimed.length === 0) {
            // A fresh read (a new statement, a new snapshot) says which
            // writer won: the thread moved, or a turn holds it.
            const settled = await tx<{ status: string; archived: boolean }[]>`
              SELECT status, archived FROM app.thread_metadata
              WHERE thread_id = ${thread.id} LIMIT 1
            `;
            const row = settled[0];
            if (row === undefined || row.status !== 'active') {
              throw new ChatThreadError(
                'THREAD_NOT_FOUND',
                'Thread not found',
                404,
              );
            }
            if (row.archived) {
              throw new ChatThreadError(
                'CHAT_THREAD_ARCHIVED',
                'This conversation is archived.',
                409,
              );
            }
            throw new TurnInProgress();
          }
          // The caps that bind the caller — their own, their teams', the
          // organization's and this key's — are measured after the claim,
          // so a repeat of an accepted send still answers its 202 and a busy
          // thread its 409. A reached cap throws, rolling the claim back.
          await assertChatTurnBudget(tx, {
            organizationId: c.get('organizationId'),
            userId: c.get('userId'),
            ...(apiKeyId !== undefined ? { apiKeyId } : {}),
            threadId: thread.id,
          });
          await addJobInTx(tx, 'chat.api_turn', {
            organizationId: c.get('organizationId'),
            userId: c.get('userId'),
            ...(apiKeyId !== undefined ? { apiKeyId } : {}),
            threadId: thread.id,
            expectedProjectId: projectId,
            userText: body.content,
            modelId: body.model,
            // The resolved provider is the choice all the way to the wire —
            // the 202 names it, and the turn refuses a pair that stops
            // resolving rather than falling back to another connector.
            providerSlug,
            providerStrict: true,
            assistantMessageId,
            ...(body.reasoningEffort !== undefined
              ? { reasoningEffort: body.reasoningEffort }
              : {}),
            ...(body.maxOutputTokens !== undefined
              ? { maxOutputTokens: body.maxOutputTokens }
              : {}),
            // A named locale PINS the reply language — the directive the
            // app lane uses lets the prompt's language win, which read as
            // the field doing nothing.
            ...(body.locale !== undefined
              ? { locale: body.locale, localeFixed: true }
              : {}),
          });
          if (scopeKey !== undefined) {
            await rememberAcceptedSend(tx, {
              organizationId: c.get('organizationId'),
              scopeKey,
              messageId: assistantMessageId,
              response: accepted,
              now,
            });
          }
        });
      } catch (error) {
        if (error instanceof TurnInProgress) {
          return c.json(
            {
              error: 'This conversation is already generating a response.',
              code: 'CHAT_TURN_IN_PROGRESS',
            },
            409,
          );
        }
        if (error instanceof ChatBudgetExceededError) {
          return restBudgetExceeded(c, error);
        }
        // A reused key with another body (`IDEMPOTENCY_KEY_REUSED`) and any
        // other domain refusal keep their own status and code.
        return domainErrorResponse(c, error);
      }

      // The repeat answers what the first attempt answered, flagged — the
      // same messageId to poll for, and nothing new queued.
      if (replay !== undefined) {
        return c.json({ ...replay, duplicate: true }, 202);
      }
      return c.json(accepted, 202);
    });
  }

  return app;
}
