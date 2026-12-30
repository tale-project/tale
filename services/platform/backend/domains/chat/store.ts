import { transactSerializable } from '@tale/shared/db/serializable';
import type { ModelPricing } from '@tale/shared/schemas/providers';
import type { Sql, TransactionSql } from 'postgres';

import {
  ThreadBusyError,
  type TurnStore,
  type UsageLedger,
} from '../../../lib/chat/turn.ts';
import { encodeChatError } from '../../../lib/shared/chat-errors.ts';
import {
  addTokenCounts,
  callCostCents,
  sumCallCostCents,
  type CallUsage,
  type TokenCounts,
} from '../../../lib/shared/pricing/token-cost.ts';
import { getProviderCatalog } from '../../core/lib/providers/catalog_fetch.ts';
import { resolveProvidersForOrg } from '../../core/lib/providers/org_providers.ts';
import { waitOutDatabaseOutage } from '../../db/boot-wait.ts';
import { toJson } from '../../db/sql.ts';
import { isDatabaseUnavailable } from '../../db/unavailable.ts';
import { addJobInTx } from '../../jobs/enqueue.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';
import { budgetPolicyActive } from '../governance/budget-gate.ts';
import { lockBudgetAdmission } from '../governance/budget-reservations.ts';
import { incrementUsageLedger } from '../governance/service.ts';
import { claimMessageSlot, type SlotClaimOptions } from '../threads/store.ts';
import {
  admitChatTurnSpend,
  type ChatTurnAdmissionExclude,
} from './budget-admission.ts';
import { createLiveTurnPublisher } from './live-progress.ts';
import { trackLiveTurn, untrackLiveTurn } from './live-turns.ts';
import { ChatThreadError, projectChatAccess } from './threads.ts';

/**
 * The Postgres-backed ports the turn pipeline writes through — the 0.5 twin
 * of `convex/chat/turn_store.ts` with the same contracts: throttled
 * streaming-progress writes (the finalize write carries the authoritative
 * text, so skipped intervals never lose the tail), cancel piggybacked on the
 * progress write, and a generations row whose ABSENCE means idle.
 *
 * Realtime rides two paths. Inside this process the store hands what it
 * writes to the progress lane as it writes it (`live-progress.ts`), with
 * the text's steps between two throttled writes on top, so a tab served by
 * the process that runs the turn sees each step at once. Every other reader
 * — a tab another process serves, a REST poll, the watchdog — reads the
 * rows, which the throttled writes keep current.
 */

/** Shortest gap between two progress writes of one turn. */
const STREAM_WRITE_INTERVAL_MS = 250;
/** Longest gap between two writes of a streaming turn (a stalled turn's
 * cancel poll is held only to the shortest). */
const STREAM_WRITE_MAX_INTERVAL_MS = 1000;
/** Characters of streamed text (answer and reasoning) per millisecond of
 * gap past the shortest one. */
const STREAM_WRITE_CHARS_PER_MS = 8;

/**
 * The gap before the next progress write of a turn that has streamed
 * `length` characters so far. Every write rewrites the whole text, so a
 * fixed gap costs bytes that grow with the square of the reply; a gap that
 * grows with the text keeps a long reply's writes linear in its length up
 * to the cap. Replies up to 2,000 characters — most of them — keep the
 * shortest gap, and the reader's constant-rate reveal absorbs the bigger
 * steps of a long one.
 */
export function streamWriteIntervalMs(length: number): number {
  return Math.min(
    STREAM_WRITE_MAX_INTERVAL_MS,
    Math.max(STREAM_WRITE_INTERVAL_MS, length / STREAM_WRITE_CHARS_PER_MS),
  );
}

/** A detached REST turn must keep the project scope its URL accepted. */
export interface ThreadWriteScope {
  userId: string;
  projectId: string | null;
  /** The one write an archive may still take: the settlement of a send
   * accepted BEFORE the thread or its project was archived — its prompt
   * beside a `cancelled` reply under the id the 202 promised. A turn's own
   * writes never set this. */
  allowArchived?: boolean;
}

/** Hold the metadata row that move/archive/trash update until the write
 * commits. A worker's earlier ownership read cannot guard this interval. */
export async function assertThreadWriteScope(
  tx: TransactionSql,
  args: ThreadWriteScope & { organizationId: string; threadId: string },
): Promise<void> {
  const refused = () =>
    new ChatThreadError(
      'THREAD_SCOPE_CHANGED',
      'The conversation is no longer writable in the accepted project scope.',
      409,
    );
  const allowArchived = args.allowArchived === true;
  const threads = await tx<{ id: string }[]>`
    SELECT t.id FROM app.threads t
    JOIN app.thread_metadata tm ON tm.thread_id = t.id
    WHERE t.id = ${args.threadId} AND t.org_id = ${args.organizationId}
      AND t.user_id = ${args.userId} AND tm.status = 'active'
      AND tm.chat_type = 'direct'
      AND (tm.archived = false OR ${allowArchived})
      AND tm.project_id IS NOT DISTINCT FROM ${args.projectId}
    FOR UPDATE OF tm
  `;
  if (threads.length === 0) throw refused();
  if (args.projectId !== null) {
    const projects = await tx<{ id: string }[]>`
      SELECT id FROM app.projects
      WHERE id = ${args.projectId} AND org_id = ${args.organizationId}
        AND (archived_at_ms IS NULL OR ${allowArchived})
      FOR SHARE
    `;
    if (
      projects.length === 0 ||
      (await projectChatAccess(tx, {
        projectId: args.projectId,
        organizationId: args.organizationId,
        userId: args.userId,
      })) !== 'ok'
    )
      throw refused();
  }
}

export async function appendMessageRow(
  sql: Sql,
  message: {
    /** A caller-minted id — the REST door names the assistant placeholder
     * in its 202 before the turn runs, so the row must land under it. */
    id?: string;
    organizationId: string;
    threadId: string;
    role: string;
    parts: unknown;
    text?: string;
    model?: string;
    providerSlug?: string;
    usage?: unknown;
    blockedReason?: string;
    error?: string;
    truncation?: { droppedMessages: number };
    status?: string;
    /** The API key that sent a user message: naming the thread it opens is
     * the key's spend too. */
    apiKeyId?: string;
    /** A guardrail refused the user message: the thread it opens is named
     * from its own words, with no model call. */
    nameWithoutModel?: boolean;
    /** What names the thread this message opens, where that is not its
     * text: the words after the skills it chose. */
    titleText?: string;
  },
  slot: SlotClaimOptions = {},
): Promise<{ id: string; sequence: number }> {
  // The slot is UNIQUE: two turns appending to one thread at once both read
  // the same max, and the one the index refuses re-claims the next slot on
  // a fresh statement instead of tying the winner's ordering.
  const row = await claimMessageSlot(async () => {
    const rows = await sql<{ id: string; order: number }[]>`
      INSERT INTO app.messages (
        thread_id, org_id, "order", step_order, role, parts, text, model,
        provider_slug, usage, blocked_reason, truncation, error, status,
        created_at_ms, id
      )
      SELECT ${message.threadId}, ${message.organizationId},
             coalesce(max("order"), -1) + 1, 0, ${message.role},
             ${message.parts === undefined ? null : sql.json(toJson(message.parts))},
             ${message.text ?? null}, ${message.model ?? null},
             ${message.providerSlug ?? null},
             ${message.usage === undefined ? null : sql.json(toJson(message.usage))},
             ${message.blockedReason ?? null},
             ${message.truncation === undefined ? null : sql.json(toJson(message.truncation))},
             ${message.error ?? null}, ${message.status ?? 'complete'},
             ${Date.now()},
             coalesce(${message.id ?? null}, gen_random_uuid()::text)
      FROM app.messages WHERE thread_id = ${message.threadId}
      ON CONFLICT (thread_id, "order", step_order) DO NOTHING
      RETURNING id, "order"
    `;
    return rows[0]; // undefined: the slot went to a concurrent append
  }, slot);
  // A turn just wrote to the thread; keep its list ordering fresh. An
  // assistant row also stamps the unread watermark; activity on a hidden
  // branch surfaces on its ROOT — the row the sidebar shows for the lineage.
  const now = Date.now();
  await sql`
    UPDATE app.threads SET updated_at_ms = ${now}
    WHERE id = ${message.threadId}
  `;
  const meta = await sql<
    {
      branchRootId: string | null;
      chatType: string;
      userId: string;
      arenaRole: string | null;
    }[]
  >`
    SELECT branch_root_id AS "branchRootId", chat_type AS "chatType",
           user_id AS "userId", arena ->> 'role' AS "arenaRole"
    FROM app.thread_metadata WHERE thread_id = ${message.threadId}
    LIMIT 1
  `;
  if (message.role === 'assistant') {
    await sql`
      UPDATE app.thread_metadata SET last_reply_at_ms = ${now}
      WHERE thread_id = ${message.threadId}
    `;
  }
  const rootId = meta[0]?.branchRootId ?? null;
  if (rootId !== null) {
    await sql`
      UPDATE app.threads SET updated_at_ms = ${now} WHERE id = ${rootId}
    `;
    if (message.role === 'assistant') {
      await sql`
        UPDATE app.thread_metadata SET last_reply_at_ms = ${now}
        WHERE thread_id = ${rootId}
      `;
    }
  }
  // The thread's first user message names the conversation: fire the AI
  // title generation exactly once — for the opening user message of an
  // untitled thread (a branch copy or an explicitly titled thread keeps
  // what it has). The hidden column of a model comparison takes the title
  // its visible partner is given (`setThreadTitleIfAbsent`): naming it too
  // would pay for a second title nobody reads.
  if (
    message.role === 'user' &&
    row.order === 0 &&
    meta[0] !== undefined &&
    meta[0].arenaRole !== 'b'
  ) {
    const firstMessage = (message.titleText ?? message.text ?? '').trim();
    if (firstMessage.length > 0) {
      const untitled = await sql<{ id: string }[]>`
        SELECT id FROM app.threads
        WHERE id = ${message.threadId} AND title IS NULL
        LIMIT 1
      `;
      if (untitled.length > 0) {
        await addJobInTx(sql, 'chat.generate_title', {
          organizationId: message.organizationId,
          threadId: message.threadId,
          userId: meta[0].userId,
          firstMessage,
          ...(message.apiKeyId !== undefined
            ? { apiKeyId: message.apiKeyId }
            : {}),
          ...(message.nameWithoutModel === true
            ? { nameWithoutModel: true }
            : {}),
        });
      }
    }
  }
  return { id: row.id, sequence: row.order };
}

/**
 * The failure-shaped finalize: no `text` means "keep whatever the throttled
 * streaming writes persisted" (the pipeline's contract) — but in Postgres the
 * streamed text and reasoning live on the GENERATION row, which the same
 * turn's `endGeneration` deletes a moment later. Copy the streamed tail onto
 * the message first, in one transaction with the failure stamp: the text
 * column, the reasoning column (the pipeline passes none on failure), and a
 * trailing text part, because the client renders parts. A tool-round
 * boundary resets the generation text BEFORE the round's text lands on the
 * parts, so a non-empty generation text is always an unsettled tail — never
 * a duplicate of a part already stored.
 */
async function finalizeWithStreamedTail(
  sql: Sql,
  message: Parameters<TurnStore['finalizeAssistantMessage']>[0],
): Promise<void> {
  await sql.begin(async (tx) => {
    const generation = await tx<{ text: string; reasoning: string | null }[]>`
      SELECT text, reasoning FROM app.generations
      WHERE thread_id = ${message.threadId} AND org_id = ${message.organizationId}
      LIMIT 1
    `;
    const streamedText = generation[0]?.text ?? '';
    const streamedReasoning = generation[0]?.reasoning ?? '';
    let parts: unknown[] | null = null;
    if (streamedText.length > 0) {
      const stored = await tx<{ parts: unknown }[]>`
        SELECT parts FROM app.messages
        WHERE id = ${message.messageId} AND org_id = ${message.organizationId}
        LIMIT 1
      `;
      const existing = Array.isArray(stored[0]?.parts) ? stored[0].parts : [];
      const last: unknown = existing.at(-1);
      const alreadyStored =
        typeof last === 'object' &&
        last !== null &&
        'type' in last &&
        last.type === 'text' &&
        'text' in last &&
        last.text === streamedText;
      parts = alreadyStored
        ? null
        : [...existing, { type: 'text', text: streamedText }];
    }
    await tx`
      UPDATE app.messages SET
        text = coalesce(nullif(${streamedText}, ''), text),
        reasoning = coalesce(
          ${message.reasoning ?? null}, nullif(${streamedReasoning}, ''), reasoning
        ),
        parts = coalesce(${parts === null ? null : tx.json(toJson(parts))}, parts),
        model = coalesce(${message.model ?? null}, model),
        provider_slug = coalesce(${message.providerSlug ?? null}, provider_slug),
        usage = coalesce(${message.usage === undefined ? null : tx.json(toJson(message.usage))}, usage),
        blocked_reason = ${message.blockedReason ?? null},
        error = ${message.error ?? null},
        status = ${settledStatus(message)}
      WHERE id = ${message.messageId} AND org_id = ${message.organizationId}
    `;
  });
}

/** The terminal status a settle writes: a failure, a user stop, or a
 * completion — the row never reads `complete` for a reply the user cut. */
function settledStatus(
  message: Parameters<TurnStore['finalizeAssistantMessage']>[0],
): 'failed' | 'cancelled' | 'complete' {
  if (message.error !== undefined) return 'failed';
  return message.cancelled === true ? 'cancelled' : 'complete';
}

/**
 * Decorate a turn store so a deferred send's row dies the moment the turn
 * persists the user message — the turn-open write, when it carries the user
 * parts. Until that write the row is the parked message's only
 * representation (the tray above the composer); from it on the thread shows
 * the bubble, and a row that survived to the action's terminal settle would
 * double-display the message for the whole generation. A settle failure is
 * logged, never fatal — the terminal settle in the action retries it.
 * (Re-homed from the retired `core/chat/turn_store.ts`: the PG store is its
 * only consumer.)
 */
function settleDeferredSendOnUserAppend(
  store: TurnStore,
  settle: () => Promise<void>,
): TurnStore {
  return {
    ...store,
    async beginTurn(setup) {
      const opened = await store.beginTurn(setup);
      if (setup.userParts !== undefined) {
        try {
          await settle();
        } catch (error) {
          console.warn('Deferred send settle at user append failed:', error);
        }
      }
      return opened;
    },
  };
}

/** A turn store over app.messages + app.generations. With
 * `onUserMessageAppended` the store is decorated to run it the moment
 * `beginTurn` persisted the user row — the deferred-send lane settles its
 * tray row there (the 0.4 `settleDeferredSendOnUserAppend` wiring). */
export function createPgTurnStore(
  sql: Sql,
  options: {
    onUserMessageAppended?: () => Promise<void>;
    scope?: ThreadWriteScope;
    /** The id the assistant placeholder is inserted under — the REST door
     * mints it before the turn runs and names it in its 202. */
    placeholderId?: string;
    /** The partner column of an arena pair: admitted together with this
     * turn up front, so its hold is left out of this open's measure. */
    admissionExclude?: ChatTurnAdmissionExclude;
  } = {},
): TurnStore {
  const store = pgTurnStore(
    sql,
    options.scope,
    options.placeholderId,
    options.admissionExclude,
  );
  return options.onUserMessageAppended !== undefined
    ? settleDeferredSendOnUserAppend(store, options.onUserMessageAppended)
    : store;
}

function pgTurnStore(
  sql: Sql,
  scope?: ThreadWriteScope,
  placeholderId?: string,
  admissionExclude?: ChatTurnAdmissionExclude,
): TurnStore {
  let lastStreamWriteAt = 0;
  let lastCancelRequested = false;
  /** The turn's push to this process's progress lane, and its clock. */
  const live = createLiveTurnPublisher();
  /** What the last progress write stored, for a poll to compare against. */
  let lastWritten: {
    text: string;
    reasoning: string;
    messageId: string | undefined;
  } | null = null;
  return {
    async appendMessage(message) {
      const stored = {
        ...message,
        text: message.parts
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join(''),
      };
      if (scope === undefined) return appendMessageRow(sql, stored);
      return transactSerializable(sql, async (tx) => {
        await assertThreadWriteScope(tx, {
          ...scope,
          organizationId: message.organizationId,
          threadId: message.threadId,
        });
        return appendMessageRow(tx, stored);
      });
    },

    async streamProgress(update) {
      const nowMs = live.stamp();
      const reasoning = update.reasoning ?? '';
      const step = {
        organizationId: update.organizationId,
        threadId: update.threadId,
        messageId: update.messageId ?? lastWritten?.messageId ?? null,
        text: update.text,
        reasoning,
      };
      // A stall's cancel poll is held only to the shortest gap: Stop must
      // not wait for the longer gap a long reply's text earns.
      const length = update.text.length + reasoning.length;
      const gapMs =
        update.poll === true
          ? STREAM_WRITE_INTERVAL_MS
          : streamWriteIntervalMs(length);
      if (update.flush !== true && nowMs - lastStreamWriteAt < gapMs) {
        // Not the row's turn yet; this process's lane still gets the step.
        live.progress({ ...step, cancelRequested: lastCancelRequested });
        return { cancelRequested: lastCancelRequested };
      }
      // A poll with nothing new to store keeps the turn alive for the
      // watchdog and reads the Stop, and leaves the text and the progress
      // lane's clock alone: rewriting an unchanged long reply on every
      // poll had every watcher read it again and push it to every tab.
      if (
        update.poll === true &&
        update.flush !== true &&
        lastWritten !== null &&
        lastWritten.text === update.text &&
        lastWritten.reasoning === reasoning &&
        (update.messageId ?? lastWritten.messageId) === lastWritten.messageId
      ) {
        const polled = await sql<{ cancelRequested: boolean }[]>`
          UPDATE app.generations SET heartbeat_at_ms = ${nowMs}
          WHERE thread_id = ${update.threadId}
            AND org_id = ${update.organizationId}
          RETURNING cancel_requested AS "cancelRequested"
        `;
        lastCancelRequested = polled[0]?.cancelRequested ?? false;
        return { cancelRequested: lastCancelRequested };
      }
      lastStreamWriteAt = nowMs;
      const writing = {
        text: update.text,
        reasoning,
        messageId: update.messageId ?? lastWritten?.messageId,
      };
      // This process's lane takes the step before the row does — the write
      // is a round trip the first words need not wait for — stamped with the
      // clock the row is about to carry.
      live.progress(
        {
          ...step,
          messageId: writing.messageId ?? null,
          cancelRequested: lastCancelRequested,
        },
        nowMs,
      );
      const rows = await sql<{ cancelRequested: boolean }[]>`
        UPDATE app.generations SET
          text = ${update.text},
          reasoning = ${reasoning},
          message_id = coalesce(${update.messageId ?? null}, message_id),
          heartbeat_at_ms = ${nowMs}, updated_at_ms = ${nowMs}
        WHERE thread_id = ${update.threadId}
          AND org_id = ${update.organizationId}
        RETURNING cancel_requested AS "cancelRequested"
      `;
      // Only a write that landed is one a poll may skip repeating: a failed
      // one leaves the row short of this text, and the next poll repairs it.
      lastWritten = writing;
      const cancelRequested = rows[0]?.cancelRequested ?? false;
      if (cancelRequested !== lastCancelRequested) {
        lastCancelRequested = cancelRequested;
        live.progress({
          ...step,
          messageId: writing.messageId ?? null,
          cancelRequested,
        });
      }
      return { cancelRequested: lastCancelRequested };
    },

    async updateAssistantParts(update) {
      await sql`
        UPDATE app.messages SET parts = ${sql.json(toJson([...update.parts]))}
        WHERE id = ${update.messageId} AND org_id = ${update.organizationId}
      `;
      // A tool step is turn PROGRESS, and the progress lane watches the
      // generation row's clock — without this bump the stream sees nothing
      // move and the trace stays invisible until the turn settles. Text
      // ticks already bump it; parts wrote silently.
      const nowMs = live.stamp();
      await sql`
        UPDATE app.generations
        SET heartbeat_at_ms = ${nowMs}, updated_at_ms = ${nowMs}
        WHERE thread_id = ${update.threadId}
          AND org_id = ${update.organizationId}
      `;
      live.parts({
        organizationId: update.organizationId,
        threadId: update.threadId,
        messageId: update.messageId,
        parts: update.parts,
        updatedAt: nowMs,
      });
    },

    // The settle must land: a restart that catches a reply as it ends is
    // waited out (`waitOutDatabaseOutage`), not turned into a placeholder
    // that stays `pending` until the generation sweep. Both forms rerun
    // safely — each sets the row to the same terminal state.
    async finalizeAssistantMessage(message) {
      await waitOutDatabaseOutage(async () => {
        if (message.text === undefined) {
          await finalizeWithStreamedTail(sql, message);
          return;
        }
        await sql`
          UPDATE app.messages SET
            text = coalesce(${message.text}, text),
            reasoning = ${message.reasoning ?? null},
            parts = coalesce(${message.parts === undefined ? null : sql.json(toJson([...message.parts]))}, parts),
            model = coalesce(${message.model ?? null}, model),
            provider_slug = coalesce(${message.providerSlug ?? null}, provider_slug),
            usage = coalesce(${message.usage === undefined ? null : sql.json(toJson(message.usage))}, usage),
            blocked_reason = ${message.blockedReason ?? null},
            error = ${message.error ?? null},
            status = ${settledStatus(message)}
          WHERE id = ${message.messageId} AND org_id = ${message.organizationId}
        `;
      });
    },

    async beginTurn(setup) {
      // A budget admission serializes the organization's opens, so it runs
      // only where a budget policy is on — decided before the transaction,
      // outside the callback a serialization failure re-runs.
      const admission =
        setup.spend !== undefined &&
        (await budgetPolicyActive(sql, setup.organizationId))
          ? setup.spend
          : undefined;
      /** The row's clock at the open that committed. */
      let openedAt = 0;
      // ONE transaction, per the contract: the user row, the placeholder,
      // and the generation row commit together or not at all — a crash
      // between them used to leave a question with no reply, or a 'pending'
      // bubble no watchdog would ever fail (the watchdog keys on the
      // generation row, which did not exist yet).
      const open = async (tx: TransactionSql) => {
        // The admission comes FIRST: its lock orders before the thread's,
        // and a reached cap throws here, rolling the open back with
        // nothing written.
        if (admission !== undefined) {
          await admitChatTurnSpend(
            tx,
            {
              organizationId: setup.organizationId,
              userId: admission.userId,
              ...(admission.apiKeyId !== undefined
                ? { apiKeyId: admission.apiKeyId }
                : {}),
              threadId: setup.threadId,
              projectIds: admission.projectIds ?? [],
            },
            admissionExclude,
          );
        }
        if (scope !== undefined) {
          await assertThreadWriteScope(tx, {
            ...scope,
            organizationId: setup.organizationId,
            threadId: setup.threadId,
          });
        }
        let userMessage: { id: string; sequence: number } | undefined;
        if (setup.userParts !== undefined) {
          userMessage = await appendMessageRow(tx, {
            organizationId: setup.organizationId,
            threadId: setup.threadId,
            role: 'user',
            parts: setup.userParts,
            text: setup.userParts
              .map((part) => (part.type === 'text' ? part.text : ''))
              .join(''),
            ...(setup.truncation !== undefined
              ? { truncation: setup.truncation }
              : {}),
            ...(setup.spend?.apiKeyId !== undefined
              ? { apiKeyId: setup.spend.apiKeyId }
              : {}),
            ...(setup.titleText !== undefined
              ? { titleText: setup.titleText }
              : {}),
          });
        }
        const assistantMessage = await appendMessageRow(tx, {
          ...(placeholderId !== undefined ? { id: placeholderId } : {}),
          organizationId: setup.organizationId,
          threadId: setup.threadId,
          role: 'assistant',
          parts: [],
          status: 'pending',
        });
        const now = live.stamp();
        openedAt = now;
        // The claim. The row's existence is the at-most-one-turn fact every
        // lane reads; a conflict means another turn holds the thread, and
        // rebinding its row (the old DO UPDATE) let two racing sends stream
        // into one row and delete it from under each other. DO NOTHING plus
        // the throw rolls the whole open back — the loser leaves no trace.
        // The row also carries the turn's hold (who spends, and what it may
        // spend), which every budget admission counts until the row is gone
        // — however the turn ends.
        const claimed = await tx<{ threadId: string }[]>`
          INSERT INTO app.generations (
            thread_id, org_id, message_id, started_at_ms, heartbeat_at_ms,
            updated_at_ms, user_id, api_key_id, reserved_cost_cents,
            reserved_tokens, project_ids
          ) VALUES (
            ${setup.threadId}, ${setup.organizationId}, ${assistantMessage.id},
            ${now}, ${now}, ${now}, ${setup.spend?.userId ?? null},
            ${setup.spend?.apiKeyId ?? null}, ${setup.spend?.costCents ?? 0},
            ${Math.ceil(setup.spend?.tokens ?? 0)},
            ${[...(setup.spend?.projectIds ?? [])]}
          )
          ON CONFLICT (thread_id) DO NOTHING
          RETURNING thread_id AS "threadId"
        `;
        if (claimed.length === 0) throw new ThreadBusyError(setup.threadId);
        // The queued marker the REST door set at its 202 ends here: from
        // this write on the generation row is the turn's proof of life.
        await tx`
          UPDATE app.thread_metadata SET
            generation_status = 'generating', stream_id = ${assistantMessage.id},
            generation_start_ms = ${now}, generation_heartbeat_at_ms = ${now},
            generation_queued_since_ms = NULL,
            cancelled_at_ms = NULL, cancelled_message_id = NULL
          WHERE thread_id = ${setup.threadId}
        `;
        return {
          ...(userMessage !== undefined ? { userMessage } : {}),
          assistantMessage,
        };
      };
      const opened = await (scope === undefined
        ? sql.begin(open)
        : transactSerializable(sql, open));
      // From here the generation row exists and this process owns the turn:
      // a stopping process settles it (`live-turns.ts`).
      trackLiveTurn({
        organizationId: setup.organizationId,
        threadId: setup.threadId,
        messageId: opened.assistantMessage.id,
      });
      live.opened({
        organizationId: setup.organizationId,
        threadId: setup.threadId,
        messageId: opened.assistantMessage.id,
        updatedAt: openedAt,
      });
      return opened;
    },

    async holdNextRound(round) {
      // Holds count only where a budget policy binds; the lock orders the
      // raise with every admission that reads it.
      if (!(await budgetPolicyActive(sql, round.organizationId))) return;
      await sql.begin(async (tx) => {
        await lockBudgetAdmission(tx, round.organizationId);
        await tx`
          UPDATE app.generations SET
            reserved_cost_cents = reserved_cost_cents + ${round.costCents},
            reserved_tokens = reserved_tokens + ${Math.ceil(round.tokens)},
            updated_at_ms = ${Date.now()}
          WHERE thread_id = ${round.threadId}
            AND org_id = ${round.organizationId}
        `;
      });
    },

    async endGeneration(generation) {
      try {
        await waitOutDatabaseOutage(() =>
          sql.begin(async (tx) => {
            await tx`
              DELETE FROM app.generations
              WHERE thread_id = ${generation.threadId}
                AND org_id = ${generation.organizationId}
            `;
            await tx`
              UPDATE app.thread_metadata SET
                generation_status = 'idle', stream_id = NULL,
                generation_heartbeat_at_ms = NULL
              WHERE thread_id = ${generation.threadId}
            `;
            // A settled turn leaves no 'pending' placeholder: the finalize
            // write precedes this on every path (completed, refused,
            // cancelled, paused, failed), so a row still pending here is one
            // whose finalize itself failed — and with the generation row
            // gone, nothing else would ever mark it. The claim above makes
            // this turn's placeholder the only pending row the thread can
            // hold.
            await tx`
              UPDATE app.messages SET status = 'failed',
                error = coalesce(error, ${UNSETTLED_TURN_ERROR})
              WHERE thread_id = ${generation.threadId}
                AND org_id = ${generation.organizationId}
                AND status = 'pending'
            `;
          }),
        );
        live.ended({
          organizationId: generation.organizationId,
          threadId: generation.threadId,
        });
      } finally {
        // Over, however it ended: a turn the outage outlasted is the sweep's,
        // and none of its steps reaches the lane after it.
        live.close();
        untrackLiveTurn(generation.threadId);
      }
    },
  };
}

/** The failure a placeholder is stamped with when its own settle never
 * landed — in the structured envelope, so every reader (the chat UI, the
 * REST door's `errorCode`) classifies it like any other failed turn. */
const UNSETTLED_TURN_ERROR = encodeChatError({
  code: 'generic',
  raw: 'the turn ended before its reply settled',
});

/** The serving pair a call is priced by. */
export interface PricedModel {
  organizationId: string;
  /** The connector's slug and the catalog id the call was made with. */
  provider: string;
  model: string;
}

/**
 * What the serving connector's catalog says a model costs. A model it does
 * not price answers nothing — an honest under-count, never a fabricated rate
 * — and so does a failed lookup, which is logged rather than losing the
 * booking.
 */
export async function catalogPricingOf(
  sql: Sql,
  served: PricedModel,
): Promise<ModelPricing | undefined> {
  try {
    const orgSlug = await resolveOrgSlug(sql, served.organizationId);
    if (orgSlug === null) return undefined;
    const connector = resolveProvidersForOrg(orgSlug).find(
      (candidate) => candidate.name === served.provider,
    );
    if (connector === undefined) return undefined;
    return (await getProviderCatalog(connector)).find(
      (candidate) => candidate.id === served.model,
    )?.pricing;
  } catch (error) {
    // A database that is away is not a price that is unknown. The organization
    // read above can meet a restart; booking the turn at 0 cents then would
    // under-count its spend for good, so the error goes to the caller, whose
    // wait for the database (`waitOutDatabaseOutage`) prices the turn again
    // once it answers.
    if (isDatabaseUnavailable(error)) throw error;
    console.warn(
      `[usage-ledger] could not price ${served.provider}/${served.model} (booking 0):`,
      error instanceof Error ? error.message : error,
    );
    return undefined;
  }
}

/**
 * What one call cost in cents: OpenRouter's own charge, else its tokens at the
 * serving connector's catalog price — through the ONE cost formula the
 * pipeline also stamps on the message (`lib/shared/pricing/token-cost.ts`).
 */
export async function estimateTurnCostCents(
  sql: Sql,
  call: PricedModel & CallUsage,
): Promise<number> {
  return callCostCents(call, await catalogPricingOf(sql, call), call.provider);
}

/** The usage ledger: the governance period-bucket aggregates
 * (`app.usage_ledger`) — the ONE ledger every read side folds, under the
 * person the turn spends for (`domains/governance/README.md`). The per-turn
 * `app.usage_events` row this used to write beside it had no reader; it is
 * retired here and dropped in a later release. */
export function createPgUsageLedger(sql: Sql): UsageLedger {
  return {
    // Booked before the reply settles, so it is held to the same wait: a
    // restart here would otherwise fail a reply that had already streamed.
    async record(entry) {
      // The moment the reply ended, whenever the database lets the booking in:
      // a rerun after a restart books the same period buckets.
      const timestamp = Date.now();
      await waitOutDatabaseOutage(async () => {
        // Priced at booking: the read side (the usage dashboard, the cost
        // budgets, the budget-status gate) sums THIS column — nothing joins a
        // price in later, so a 0 here is model spend that never existed.
        const costEstimateCents = sumCallCostCents(
          entry.calls,
          await catalogPricingOf(sql, entry),
          entry.provider,
        );
        const tokens = entry.calls.reduce<TokenCounts>(addTokenCounts, {
          inputTokens: 0,
          outputTokens: 0,
        });
        // One transaction: each bucket is an upsert that adds to a running
        // sum, so a database that failed after the first would have the turn
        // counted twice there by the rerun.
        await sql.begin((tx) =>
          incrementUsageLedger(tx, {
            organizationId: entry.organizationId,
            userId: entry.userId,
            ...(entry.apiKeyId !== undefined
              ? { apiKeyId: entry.apiKeyId }
              : {}),
            ...tokens,
            calls: entry.calls,
            ...(entry.estimated === true ? { estimated: true } : {}),
            costEstimateCents,
            timestamp,
            ...(entry.agentSlug !== undefined
              ? { agentSlug: entry.agentSlug }
              : {}),
            model: entry.model,
            provider: entry.provider,
            source: 'chat',
            ...(entry.projectIds !== undefined
              ? { projectIds: entry.projectIds }
              : {}),
          }),
        );
      });
    },
  };
}

/**
 * Record a turn that died before producing anything — the REST turn job's
 * failure lane: the caller must SEE why their accepted message never got a
 * reply, so the error lands as an assistant row in the conversation.
 */
export async function appendAssistantErrorMessage(
  sql: Sql,
  args: {
    /** The id the REST door promised in its 202, when the turn never opened
     * a placeholder of its own — the failure lands under that id. */
    id?: string;
    organizationId: string;
    threadId: string;
    model?: string;
    error: string;
  },
): Promise<void> {
  await appendMessageRow(sql, {
    ...(args.id !== undefined ? { id: args.id } : {}),
    organizationId: args.organizationId,
    threadId: args.threadId,
    role: 'assistant',
    parts: [],
    ...(args.model !== undefined ? { model: args.model } : {}),
    error: args.error,
  });
}

/** The reply a stop cut before its turn ever opened — a send still queued
 * when `DELETE …/generation` arrived: the id the 202 promised gets its
 * terminal row the way the app's own stop settles one (`status:
 * 'cancelled'`, the finish reason beside it), with nothing streamed and
 * nothing to bill, so the poll's `lastStatus` and the message agree. */
export async function appendAssistantCancelledMessage(
  sql: Sql,
  args: {
    id?: string;
    organizationId: string;
    threadId: string;
    model?: string;
    providerSlug?: string;
  },
): Promise<void> {
  await appendMessageRow(sql, {
    ...(args.id !== undefined ? { id: args.id } : {}),
    organizationId: args.organizationId,
    threadId: args.threadId,
    role: 'assistant',
    parts: [],
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.providerSlug !== undefined
      ? { providerSlug: args.providerSlug }
      : {}),
    usage: { finishReason: 'cancelled' },
    status: 'cancelled',
  });
}
