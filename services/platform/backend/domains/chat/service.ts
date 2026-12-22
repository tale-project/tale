import type { Sql } from 'postgres';

import type { TurnOutcome } from '../../../lib/chat/turn.ts';
import { settled } from '../../../lib/utils/settled.ts';
import {
  executeTurn,
  type ExecuteTurnArgs,
} from '../../core/chat/turn_action.ts';
import { createCtxShim } from '../../lib/ctx-shim.ts';
import { embeddingMeter } from '../knowledge/embedding-meter.ts';
import { readConversationAgent } from './agents.ts';
import {
  assertChatTurnBudget,
  type ChatTurnAdmissionExclude,
} from './budget-admission.ts';
import { imageReadMeter } from './image-read-meter.ts';
import { chatSettingsTools } from './proposals.ts';
import { chatShimHandlers } from './shim.ts';
import { createPgTurnStore, createPgUsageLedger } from './store.ts';
import { chatWorkTools } from './work-tools.ts';

/**
 * The chat lane's host: one user turn end to end, by REUSING the 0.4
 * `executeTurn` verbatim — model resolution, attachment gate, history
 * budget, context assembly, guardrails, tool rounds, streaming — with its
 * two write ports swapped for Postgres (`createPgTurnStore`,
 * `createPgUsageLedger`) and every `ctx.run*` dispatched through
 * `chatShimHandlers`. The 0.4 retrieval executor (`rag_search` /
 * `rag_fetch` / `web_fetch`) is NOT overridden: `executeTurn` builds it on
 * the same shim ctx, so it runs unchanged over 0.5 SQL. Its knowledge
 * searches embed their query through the meter this host hands
 * `executeTurn` (`meterEmbeddings`): the turn's own spend, held and booked
 * like the reply — and so is each read of a picture for a model that cannot
 * see it (`meterImageReads`). Beside it the host hands the work tools
 * (`work-tools.ts`), the shared tools every agent turn makes things with.
 *
 * Same execution contract as the 0.4 action host: the caller awaits the
 * turn (at-most-once, no retry — an LLM spend must not replay), streaming
 * progress lands on `app.generations` (polled by the stream lane, see
 * `store.ts`), and
 * cancel is a flag on that row the throttled progress writes read back.
 */

export interface ChatTurnRequest {
  readonly organizationId: string;
  readonly userId: string;
  /** REST: the API key that authenticated the send — its own budget caps
   * bind the turn, and the turn's usage is booked against it. */
  readonly apiKeyId?: string;
  readonly threadId: string;
  /** REST pins the accepted URL scope; session turns omit this. */
  readonly expectedProjectId?: string | null;
  readonly userText: string;
  readonly attachments?: ExecuteTurnArgs['attachments'];
  readonly modelId?: string;
  readonly providerSlug?: string;
  /** REST: the named provider is a choice the turn must keep (see
   * `ExecuteTurnArgs.providerStrict`). */
  readonly providerStrict?: boolean;
  readonly reasoningEffort?: ExecuteTurnArgs['reasoningEffort'];
  /** REST: the caller's reply ceiling for this turn (see
   * `ExecuteTurnArgs.maxOutputTokens`). */
  readonly maxOutputTokens?: number;
  /** REST: the assistant message id the 202 already named — the store
   * inserts the placeholder under it, so a caller that lost the response
   * can still find its reply. */
  readonly placeholderId?: string;
  readonly locale?: string;
  /** REST: `locale` was named on the send, so it pins the reply language
   * (see `ExecuteTurnArgs.localeFixed`). */
  readonly localeFixed?: boolean;
  readonly resend?: boolean;
  /** Auto — the server resolves a concrete (provider, model) pair for THIS
   * message before anything binds. Exactly one of modelId / this. */
  readonly modelSelection?: 'auto';
  /** Runs the moment the turn-open write persisted the user message — the
   * deferred-send lane settles its tray row here, so the parked message is
   * never shown twice (bubble + "sending" row) for the whole generation.
   * Never called on a turn that refused or threw before that write. */
  readonly onUserMessageAppended?: () => Promise<void>;
  /** Arena: the partner column, admitted together with this turn by the
   * door (room for both), so neither the early measure nor the open counts
   * the hold the other column wrote first. */
  readonly admissionExclude?: ChatTurnAdmissionExclude;
}

export async function runChatTurn(
  sql: Sql,
  request: ChatTurnRequest,
): Promise<TurnOutcome> {
  // Every lane's budget admission, before the turn spends anything (an
  // attachment's transcript, the model call): a cap that binds the sender
  // and is already reached refuses with `BUDGET_EXCEEDED`, nothing written.
  // It is measured beside the turn's own reads and judged before any of
  // their verdicts (`executeTurn`'s `admission`), so its round trips are not
  // added to the wait for the reply's first words.
  const admission = settled(
    assertChatTurnBudget(sql, {
      organizationId: request.organizationId,
      userId: request.userId,
      ...(request.apiKeyId !== undefined ? { apiKeyId: request.apiKeyId } : {}),
      threadId: request.threadId,
      ...(request.admissionExclude !== undefined
        ? { exclude: request.admissionExclude }
        : {}),
    }),
  );
  const shim = createCtxShim(chatShimHandlers(sql));
  const args: ExecuteTurnArgs = {
    organizationId: request.organizationId,
    userId: request.userId,
    ...(request.apiKeyId !== undefined ? { apiKeyId: request.apiKeyId } : {}),
    threadId: request.threadId,
    ...(request.expectedProjectId !== undefined
      ? { expectedProjectId: request.expectedProjectId }
      : {}),
    userText: request.userText,
    ...(request.attachments !== undefined
      ? { attachments: request.attachments }
      : {}),
    ...(request.modelId !== undefined ? { modelId: request.modelId } : {}),
    ...(request.modelSelection !== undefined
      ? { modelSelection: request.modelSelection }
      : {}),
    ...(request.providerSlug !== undefined
      ? { providerSlug: request.providerSlug }
      : {}),
    ...(request.providerStrict === true ? { providerStrict: true } : {}),
    ...(request.reasoningEffort !== undefined
      ? { reasoningEffort: request.reasoningEffort }
      : {}),
    ...(request.maxOutputTokens !== undefined
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    locale: request.locale ?? 'en',
    ...(request.localeFixed === true ? { localeFixed: true } : {}),
    ...(request.resend === true ? { resend: true } : {}),
  };
  return executeTurn(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reused 0.4 host; every ctx facility it touches is covered by chatShimHandlers
    shim as unknown as Parameters<typeof executeTurn>[0],
    args,
    {
      admission,
      deps: {
        store: createPgTurnStore(sql, {
          ...(request.onUserMessageAppended !== undefined
            ? { onUserMessageAppended: request.onUserMessageAppended }
            : {}),
          ...(request.placeholderId !== undefined
            ? { placeholderId: request.placeholderId }
            : {}),
          ...(request.admissionExclude !== undefined
            ? { admissionExclude: request.admissionExclude }
            : {}),
          ...(request.expectedProjectId !== undefined
            ? {
                scope: {
                  userId: request.userId,
                  projectId: request.expectedProjectId,
                },
              }
            : {}),
        }),
        usage: createPgUsageLedger(sql),
      },
      meterEmbeddings: (subject) =>
        embeddingMeter(sql, {
          organizationId: request.organizationId,
          subject,
        }),
      // The reads of a picture a model that cannot see it is told of: the
      // sender's spend as well, held and booked under their own label.
      meterImageReads: (subject) =>
        imageReadMeter(sql, {
          organizationId: request.organizationId,
          subject,
        }),
      // The project agent the conversation answers as, when the person chose
      // one (or the project's default did when the chat started or moved).
      conversationAgent: (turn) =>
        readConversationAgent(sql, {
          organizationId: request.organizationId,
          ...turn,
        }),
      // The read and proposal tools for projects and agents, for a person
      // who may change them, chatting in the app: the model proposes, the
      // person applies the card. An API send gets none — nobody there
      // could apply what it proposed.
      ...(request.apiKeyId === undefined &&
      request.expectedProjectId === undefined
        ? {
            settingsTools: (turn: {
              rootThreadId: string;
              projectId: string | null;
            }) =>
              chatSettingsTools(sql, {
                organizationId: request.organizationId,
                userId: request.userId,
                rootThreadId: turn.rootThreadId,
                projectId: turn.projectId,
              }),
          }
        : {}),
      // The work tools — files, images, skills, the light sandbox — as the
      // organization's policies allow them, acting for the chat's person.
      workTools: (turn) =>
        chatWorkTools(sql, {
          organizationId: request.organizationId,
          userId: request.userId,
          ...(request.apiKeyId !== undefined
            ? { apiKeyId: request.apiKeyId }
            : {}),
          threadId: request.threadId,
          ...turn,
        }),
    },
  );
}
