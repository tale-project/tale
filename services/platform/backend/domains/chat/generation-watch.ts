import type { SSEStreamingApi } from 'hono/streaming';
import type { Sql } from 'postgres';

import { logDetail } from '../../db/unavailable.ts';
import {
  createHeartbeat,
  createStreamWriter,
  type FanoutStream,
  frameEvent,
  jitteredRetryMs,
  type StreamWriter,
} from '../../realtime/sse-fanout.ts';
import {
  type LiveTurnEvent,
  subscribeLiveTurnEvents,
} from './live-progress.ts';
import {
  type MessageView,
  readLastMessageView,
  readMessageViewsByIds,
} from './message-views.ts';

/**
 * The process-shared watcher behind the per-thread chat progress lane.
 *
 * Every open chat tab used to poll its thread's generation row every 250 ms
 * for as long as the tab stayed open — four queries a second per tab even
 * while nothing ran, a parts read on every tick of a running turn, and a
 * whole-transcript read per tab when the turn settled. The watcher does the
 * same work once per PROCESS: one light read per tick for every watched
 * thread (which generations exist and when they last moved), the full text
 * and parts only for the threads that moved, and the settled row alone —
 * not the transcript — once per settled turn, shared by every tab watching
 * it.
 *
 * A turn this process runs does not wait for the poll: its store pushes
 * every step to the watcher as it happens (`live-progress.ts`) — the open,
 * the text and reasoning, the parts, the end — and the watcher sends it to
 * the tabs at once. The poll stays the lane's backstop and its only source
 * for a turn another process runs; a read it began before a pushed step
 * never overwrites that step, nor settles a turn the push just opened.
 *
 * What a tab sees is unchanged: an immediate `idle` on an idle thread,
 * `progress` (message id, text, reasoning, cancel flag, parts only when they
 * changed) whenever the turn moves, `settled` with the final row when it
 * ends, heartbeats on an idle lane.
 */

/** Watched threads up to which the light read names them; past it, the
 * in-flight generations are few enough to read whole and filter here. */
const NAMED_READ_LIMIT = 500;
/** The writer key of a progress snapshot: an unsent one is replaced. */
const PROGRESS_FRAME = 'progress';
/**
 * Characters a progress lane may have queued before it is treated as gone.
 * A snapshot replaces the one a tab has not taken, so a lane holds a few
 * frames at most (one being sent, one waiting, the settled row); the
 * ceiling only has to clear a few of the largest, which with a long
 * agentic turn's parts pass a megabyte each.
 */
const PROGRESS_MAX_PENDING_BYTES = 16 * 1024 * 1024;

export interface GenerationWatchOptions {
  pollIntervalMs: number;
  /** The poll's gap while a watched turn runs in another process — the one
   * kind of turn whose steps no push brings. Defaults to `pollIntervalMs`. */
  activePollIntervalMs?: number;
  heartbeatIntervalMs: number;
  errorBackoffMs?: number;
  maxPendingWrites?: number;
}

interface GenerationState {
  messageId: string | null;
  text: string;
  reasoning: string;
  cancelRequested: boolean;
  updatedAt: number;
}

interface ThreadWatch {
  readonly threadId: string;
  readonly organizationId: string;
  readonly subscribers: Set<ThreadSubscriber>;
  /** The live generation as last read, or null while the thread is idle. */
  generation: GenerationState | null;
  /** The message id of the turn that ran last; a settle falls back to it. */
  lastMessageId: string | null;
  /** The live parts, serialized: subscribers compare by identity. */
  partsJson: string | null;
  parts: unknown[] | null;
  /** Whether a read has resolved this thread's state at least once. */
  known: boolean;
  /** Bumped by every pushed step: a read that began at another value is
   * older than what the push brought, and is not applied. */
  pushes: number;
  /** Whether the live generation's newest step came by push — false for a
   * turn another process runs, which only the poll can follow. */
  pushed: boolean;
}

interface ThreadSubscriber extends FanoutStream {
  readonly watch: ThreadWatch;
  writer: StreamWriter;
  /** The newest generation update this tab was shown. */
  lastSeenUpdate: number;
  /** The parts this tab was last sent (identity of `ThreadWatch.partsJson`). */
  lastPartsJson: string | null;
  /** Whether the newest progress frame queued for this tab carries parts. */
  progressCarriesParts: boolean;
  /** Whether this tab has seen the current turn (owes it a `settled`). */
  generating: boolean;
  finish: () => void;
}

interface LightRow {
  threadId: string;
  orgId: string;
  messageId: string | null;
  updatedAt: number;
}

interface FullRow {
  threadId: string;
  orgId: string;
  messageId: string | null;
  text: string;
  reasoning: string;
  cancelRequested: boolean;
  updatedAt: number;
}

export interface GenerationWatch {
  /** Serve one tab's lane until it ends. The thread's ownership was proved
   * by the caller. */
  attach: (
    stream: SSEStreamingApi,
    target: { organizationId: string; threadId: string },
  ) => Promise<void>;
  /** Threads watched (tests and telemetry). */
  threads: () => number;
}

export function createGenerationWatch(
  sql: Sql,
  options: GenerationWatchOptions,
): GenerationWatch {
  const errorBackoffMs = options.errorBackoffMs ?? 1_000;
  const activePollIntervalMs =
    options.activePollIntervalMs ?? options.pollIntervalMs;
  const watches = new Map<string, ThreadWatch>();
  let loopRunning = false;
  /** Stops listening to this process's turns; set while any tab watches. */
  let unsubscribe: (() => void) | null = null;

  const heartbeat = createHeartbeat({
    intervalMs: options.heartbeatIntervalMs,
    streams: function* () {
      for (const watch of watches.values()) {
        for (const subscriber of watch.subscribers) {
          yield { target: subscriber, writer: subscriber.writer };
        }
      }
    },
  });

  function progressFrame(watch: ThreadWatch, withParts: boolean): string {
    const generation = watch.generation;
    return frameEvent({
      event: 'progress',
      data: JSON.stringify({
        messageId: generation?.messageId ?? null,
        text: generation?.text ?? '',
        reasoning: generation?.reasoning ?? '',
        cancelRequested: generation?.cancelRequested ?? false,
        ...(withParts && watch.parts !== null ? { parts: watch.parts } : {}),
        serverNow: Date.now(),
      }),
    });
  }

  /** Bring every tab of a thread up to the thread's current state. */
  function publish(
    watch: ThreadWatch,
    settled: MessageView | null | undefined,
  ): void {
    let shared: string | null = null;
    let sharedWithParts: string | null = null;
    const settledFrame =
      settled === undefined
        ? null
        : frameEvent({
            event: 'settled',
            data: JSON.stringify({ message: settled }),
          });
    for (const subscriber of watch.subscribers) {
      if (subscriber.ended) continue;
      const generation = watch.generation;
      if (generation !== null) {
        if (generation.updatedAt <= subscriber.lastSeenUpdate) continue;
        subscriber.generating = true;
        subscriber.lastSeenUpdate = generation.updatedAt;
        // Each frame is the whole reply so far, so one a tab has not taken
        // yet is replaced by the next instead of queued behind it: a tab
        // that fell behind holds one snapshot, not every tick it missed.
        // Parts ride along only when they CHANGED for this tab (a tool
        // result can be large, a RAG page, and text ticks four times a
        // second) — or when the frame replaces one that carried them.
        if (
          watch.partsJson !== null &&
          (watch.partsJson !== subscriber.lastPartsJson ||
            (subscriber.progressCarriesParts &&
              subscriber.writer.unsent(PROGRESS_FRAME)))
        ) {
          subscriber.lastPartsJson = watch.partsJson;
          subscriber.progressCarriesParts = true;
          sharedWithParts ??= progressFrame(watch, true);
          subscriber.writer.write(sharedWithParts, {
            replaces: PROGRESS_FRAME,
          });
        } else {
          subscriber.progressCarriesParts = false;
          shared ??= progressFrame(watch, false);
          subscriber.writer.write(shared, { replaces: PROGRESS_FRAME });
        }
      } else if (subscriber.generating && settledFrame !== null) {
        // The row's absence is the settle signal — ship the final row.
        subscriber.generating = false;
        subscriber.lastSeenUpdate = 0;
        subscriber.lastPartsJson = null;
        subscriber.progressCarriesParts = false;
        subscriber.writer.write(settledFrame);
      }
    }
  }

  async function readLight(threadIds: readonly string[]): Promise<LightRow[]> {
    if (threadIds.length <= NAMED_READ_LIMIT) {
      return sql<LightRow[]>`
        SELECT thread_id AS "threadId", org_id AS "orgId",
               message_id AS "messageId",
               updated_at_ms::float8 AS "updatedAt"
        FROM app.generations
        WHERE thread_id = ANY(${threadIds}::text[])
      `;
    }
    // Many watched threads: the in-flight generations are the smaller set.
    return sql<LightRow[]>`
      SELECT thread_id AS "threadId", org_id AS "orgId",
             message_id AS "messageId",
             updated_at_ms::float8 AS "updatedAt"
      FROM app.generations
    `;
  }

  async function readFull(threadIds: readonly string[]): Promise<FullRow[]> {
    if (threadIds.length === 0) return [];
    return sql<FullRow[]>`
      SELECT thread_id AS "threadId", org_id AS "orgId",
             message_id AS "messageId", text, reasoning,
             cancel_requested AS "cancelRequested",
             updated_at_ms::float8 AS "updatedAt"
      FROM app.generations
      WHERE thread_id = ANY(${threadIds}::text[])
    `;
  }

  async function readParts(
    pairs: readonly { organizationId: string; messageId: string }[],
  ): Promise<Map<string, unknown[]>> {
    if (pairs.length === 0) return new Map();
    const ids = pairs.map((pair) => pair.messageId);
    const orgIds = pairs.map((pair) => pair.organizationId);
    const rows = await sql<{ id: string; parts: unknown }[]>`
      SELECT id, parts FROM app.messages
      WHERE (id, org_id) IN (
        SELECT * FROM unnest(${ids}::text[], ${orgIds}::text[])
      )
    `;
    const out = new Map<string, unknown[]>();
    for (const row of rows) {
      if (Array.isArray(row.parts)) out.set(row.id, row.parts);
    }
    return out;
  }

  /** One pass over every watched thread. */
  async function poll(): Promise<void> {
    const threadIds = [...watches.keys()];
    if (threadIds.length === 0) return;
    /** Each watch's pushes when the pass began: a watch a push moved since
     * has newer state than anything this pass reads. */
    const pushesAt = new Map<ThreadWatch, number>();
    for (const watch of watches.values()) pushesAt.set(watch, watch.pushes);
    const pushedSince = (watch: ThreadWatch): boolean =>
      pushesAt.get(watch) !== watch.pushes;
    const light = new Map<string, LightRow>();
    for (const row of await readLight(threadIds)) {
      const watch = watches.get(row.threadId);
      if (watch !== undefined && watch.organizationId === row.orgId) {
        light.set(row.threadId, row);
      }
    }
    const moved: string[] = [];
    const settledWatches: ThreadWatch[] = [];
    for (const watch of watches.values()) {
      if (pushedSince(watch)) continue;
      const row = light.get(watch.threadId);
      if (row !== undefined) {
        if (
          watch.generation === null ||
          row.updatedAt > watch.generation.updatedAt
        ) {
          moved.push(watch.threadId);
        }
      } else if (watch.generation !== null) {
        settledWatches.push(watch);
      } else if (!watch.known) {
        watch.known = true;
      }
    }

    const full = await readFull(moved);
    const partsWanted: { organizationId: string; messageId: string }[] = [];
    const refreshed: ThreadWatch[] = [];
    for (const row of full) {
      const watch = watches.get(row.threadId);
      if (watch === undefined || watch.organizationId !== row.orgId) continue;
      if (pushedSince(watch)) continue;
      watch.known = true;
      watch.pushed = false;
      watch.generation = {
        messageId: row.messageId ?? watch.lastMessageId,
        text: row.text,
        reasoning: row.reasoning,
        cancelRequested: row.cancelRequested,
        updatedAt: row.updatedAt,
      };
      if (row.messageId !== null) {
        watch.lastMessageId = row.messageId;
        partsWanted.push({
          organizationId: watch.organizationId,
          messageId: row.messageId,
        });
      }
      refreshed.push(watch);
    }
    const parts = await readParts(partsWanted);
    for (const watch of refreshed) {
      if (pushedSince(watch)) continue;
      const live =
        watch.generation?.messageId != null
          ? parts.get(watch.generation.messageId)
          : undefined;
      if (live !== undefined) {
        const serialized = JSON.stringify(live);
        if (serialized !== watch.partsJson) {
          watch.partsJson = serialized;
          watch.parts = live;
        }
      }
      publish(watch, undefined);
    }

    if (settledWatches.length > 0) {
      const named = settledWatches
        .filter((watch) => watch.lastMessageId !== null)
        .map((watch) => ({
          organizationId: watch.organizationId,
          messageId: watch.lastMessageId ?? '',
        }));
      const views = await readMessageViewsByIds(sql, named);
      for (const watch of settledWatches) {
        // A push opened a turn (or settled this one) meanwhile.
        if (pushedSince(watch) || watch.generation === null) continue;
        let message: MessageView | null =
          watch.lastMessageId !== null
            ? (views.get(watch.lastMessageId) ?? null)
            : null;
        message ??= await readLastMessageView(
          sql,
          watch.organizationId,
          watch.threadId,
        );
        if (pushedSince(watch) || watch.generation === null) continue;
        watch.generation = null;
        watch.partsJson = null;
        watch.parts = null;
        publish(watch, message);
      }
    }
  }

  /** A pushed step of a turn this process runs (`live-progress.ts`). */
  function onLiveTurn(event: LiveTurnEvent): void {
    const watch = watches.get(event.threadId);
    if (watch === undefined || watch.organizationId !== event.organizationId) {
      return;
    }
    switch (event.kind) {
      case 'opened': {
        watch.pushes += 1;
        watch.pushed = true;
        watch.known = true;
        watch.generation = {
          messageId: event.messageId,
          text: '',
          reasoning: '',
          cancelRequested: false,
          updatedAt: event.updatedAt,
        };
        watch.lastMessageId = event.messageId;
        // The placeholder opens with no parts, as the row reads.
        watch.partsJson = '[]';
        watch.parts = [];
        publish(watch, undefined);
        return;
      }
      case 'progress': {
        const current = watch.generation;
        if (current !== null && event.updatedAt <= current.updatedAt) return;
        watch.pushes += 1;
        watch.pushed = true;
        watch.known = true;
        const messageId =
          event.messageId ?? current?.messageId ?? watch.lastMessageId;
        const unchanged =
          current !== null &&
          current.messageId === messageId &&
          current.text === event.text &&
          current.reasoning === event.reasoning &&
          current.cancelRequested === event.cancelRequested;
        watch.generation = {
          messageId,
          text: event.text,
          reasoning: event.reasoning,
          cancelRequested: event.cancelRequested,
          updatedAt: event.updatedAt,
        };
        if (messageId !== null) watch.lastMessageId = messageId;
        // A write of a step the push already sent only moves the clock.
        if (!unchanged) publish(watch, undefined);
        return;
      }
      case 'parts': {
        const current = watch.generation;
        if (current === null) return;
        watch.pushes += 1;
        const serialized = JSON.stringify(event.parts);
        if (event.updatedAt > current.updatedAt) {
          watch.generation = { ...current, updatedAt: event.updatedAt };
        }
        if (serialized === watch.partsJson) return;
        watch.partsJson = serialized;
        watch.parts = [...event.parts];
        publish(watch, undefined);
        return;
      }
      case 'ended':
        settlePushed(watch, event.messageId);
        return;
    }
  }

  /** The pushed end of a turn: ship the settled row now, not a poll later. */
  function settlePushed(watch: ThreadWatch, messageId: string | null): void {
    const ended = watch.generation;
    if (ended === null) return;
    // The end of another turn than the one the lane shows.
    if (messageId !== null && ended.messageId !== null) {
      if (ended.messageId !== messageId) return;
    }
    watch.pushes += 1;
    const settledId = messageId ?? ended.messageId ?? watch.lastMessageId;
    const read = async (): Promise<MessageView | null> => {
      const view =
        settledId === null
          ? null
          : ((
              await readMessageViewsByIds(sql, [
                { organizationId: watch.organizationId, messageId: settledId },
              ])
            ).get(settledId) ?? null);
      return (
        view ??
        (await readLastMessageView(sql, watch.organizationId, watch.threadId))
      );
    };
    read().then(
      (message) => {
        // Settled by the poll meanwhile, or the next turn already opened.
        if (watches.get(watch.threadId) !== watch) return;
        const current = watch.generation;
        if (current === null || current.messageId !== ended.messageId) return;
        watch.pushes += 1;
        watch.generation = null;
        watch.partsJson = null;
        watch.parts = null;
        publish(watch, message);
      },
      (error: unknown) => {
        // The poll settles it: the row is gone, and it reads the same view.
        console.warn(
          `[chat] the settled reply of thread ${watch.threadId} could not be read; the poll will settle it:`,
          logDetail(error),
        );
        watch.pushes += 1;
      },
    );
  }

  function schedule(delayMs: number): void {
    setTimeout(() => {
      void loop();
    }, delayMs);
  }

  async function loop(): Promise<void> {
    if (watches.size === 0) {
      loopRunning = false;
      heartbeat.stop();
      unsubscribe?.();
      unsubscribe = null;
      return;
    }
    try {
      await poll();
    } catch (error) {
      console.error(
        '[chat] stream poll failed, backing off:',
        logDetail(error),
      );
      schedule(errorBackoffMs);
      return;
    }
    schedule(
      followingRemoteTurn() ? activePollIntervalMs : options.pollIntervalMs,
    );
  }

  /** Whether a watched turn runs elsewhere: then the poll is its only path
   * to the tabs, and follows it at the shorter gap. */
  function followingRemoteTurn(): boolean {
    for (const watch of watches.values()) {
      if (watch.generation !== null && !watch.pushed) return true;
    }
    return false;
  }

  function ensureLoop(): void {
    heartbeat.start();
    unsubscribe ??= subscribeLiveTurnEvents(onLiveTurn);
    if (loopRunning) return;
    loopRunning = true;
    schedule(options.pollIntervalMs);
  }

  /** The thread's state for a tab that just arrived: one read, the same
   * one the per-tab lane made, so an idle thread answers `idle` at once. A
   * push that reaches the watch while it reads holds the newer state; the
   * parts are still read when the push brought none. */
  async function prime(watch: ThreadWatch): Promise<void> {
    const pushes = watch.pushes;
    const rows = await readFull([watch.threadId]);
    const row = rows.find(
      (candidate) => candidate.orgId === watch.organizationId,
    );
    watch.known = true;
    const pushed = watch.pushes !== pushes;
    if (!pushed) {
      if (row === undefined) {
        watch.generation = null;
        return;
      }
      watch.pushed = false;
      watch.generation = {
        messageId: row.messageId ?? watch.lastMessageId,
        text: row.text,
        reasoning: row.reasoning,
        cancelRequested: row.cancelRequested,
        updatedAt: row.updatedAt,
      };
    }
    const messageId = pushed
      ? (watch.generation?.messageId ?? null)
      : (row?.messageId ?? null);
    if (messageId === null || (pushed && watch.parts !== null)) return;
    watch.lastMessageId = messageId;
    const partsPushes = watch.pushes;
    const parts = await readParts([
      { organizationId: watch.organizationId, messageId },
    ]);
    const live = parts.get(messageId);
    if (
      live !== undefined &&
      (watch.pushes === partsPushes || watch.parts === null)
    ) {
      watch.partsJson = JSON.stringify(live);
      watch.parts = live;
    }
  }

  return {
    threads: () => watches.size,
    attach(stream, target) {
      return new Promise<void>((resolve) => {
        if (stream.aborted) {
          resolve();
          return;
        }
        let watch = watches.get(target.threadId);
        const fresh = watch === undefined;
        if (watch === undefined) {
          watch = {
            threadId: target.threadId,
            organizationId: target.organizationId,
            subscribers: new Set(),
            generation: null,
            lastMessageId: null,
            partsJson: null,
            parts: null,
            known: false,
            pushes: 0,
            pushed: false,
          };
          watches.set(target.threadId, watch);
        }
        const owned = watch;
        // The writer needs the lane's shared state and the subscriber needs
        // the writer: build the state first, then extend it in place so both
        // hold the same object.
        const state: FanoutStream = {
          stream,
          lastWriteAt: Date.now(),
          ended: false,
        };
        const end = (): void => {
          if (state.ended) return;
          state.ended = true;
          owned.subscribers.delete(subscriber);
          if (owned.subscribers.size === 0) watches.delete(owned.threadId);
          subscriber.finish();
        };
        const writer = createStreamWriter(state, {
          maxPendingWrites: options.maxPendingWrites,
          maxPendingBytes: PROGRESS_MAX_PENDING_BYTES,
          onOverflow: () => {
            console.warn(
              '[chat] a progress lane stopped reading; ending it so it reconnects',
            );
            end();
            stream.abort();
          },
        });
        const subscriber: ThreadSubscriber = Object.assign(state, {
          watch: owned,
          lastSeenUpdate: 0,
          lastPartsJson: null,
          progressCarriesParts: false,
          generating: false,
          writer,
          finish: () => {
            void writer.flushed().then(() => resolve());
          },
        });
        stream.onAbort(end);
        owned.subscribers.add(subscriber);
        ensureLoop();

        const greet = (): void => {
          if (subscriber.ended) return;
          // Spread the browsers' native reconnects after a deploy.
          const retry = `retry: ${jitteredRetryMs()}\n\n`;
          if (owned.generation === null) {
            // Resolve the tab's initial state IMMEDIATELY: an idle thread
            // must not wait a heartbeat interval to learn nothing is running
            // (the send affordance keys off this).
            subscriber.writer.write(
              retry + frameEvent({ event: 'idle', data: '' }),
            );
            return;
          }
          subscriber.writer.write(retry);
          publish(owned, undefined);
        };
        if (fresh || !owned.known) {
          prime(owned).then(greet, (error: unknown) => {
            console.warn('[chat] stream initial probe failed:', error);
            subscriber.writer.write(`retry: ${jitteredRetryMs()}\n\n`);
          });
        } else {
          greet();
        }
      });
    },
  };
}
