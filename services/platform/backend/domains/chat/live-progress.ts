/**
 * A live turn's progress, handed from the turn store to the progress lane
 * inside one process — the push half of `/threads/:id/stream`.
 *
 * The lane used to learn about a turn only by polling the generation row
 * every 250 ms, so every reply's first words waited up to a whole poll tick
 * (and every later step another one) after the model had sent them: the
 * single biggest cost the platform added to time to first token. A chat turn
 * from the app runs in the api process that took its send, which is the
 * process its tab's lane is served from whenever the deployment runs one api
 * (the default): the store publishes here what it writes — the turn's open,
 * its streamed text and reasoning, its settled parts, its end — and the
 * lane's watcher (`generation-watch.ts`) pushes it to the tabs at once.
 *
 * Text is published at the store's own pace, not the database's: the first
 * words at once, then every {@link liveStreamIntervalMs} — finer than the
 * throttled progress writes, which stay what they were for every reader in
 * another process, for the heartbeat and for the cancel read. Nothing here
 * is durable: a tab that misses an event (it attached later, or it is served
 * by another process) gets the same state from the row, through the poll
 * that stays the lane's backstop.
 */

/** Shortest gap between two in-process text events of one turn. */
const LIVE_STREAM_INTERVAL_MS = 40;
/** Longest gap between two in-process text events of one turn. */
const LIVE_STREAM_MAX_INTERVAL_MS = 250;
/** Characters of streamed text per millisecond of gap past the shortest. */
const LIVE_STREAM_CHARS_PER_MS = 32;

/**
 * The gap before a turn that has streamed `length` characters publishes its
 * text again. Every event carries the whole text so far, so the gap grows
 * with the text, as the store's write gap does, at a quarter of it: a short
 * reply streams at about 25 frames a second and a long one stays linear in
 * its length.
 */
export function liveStreamIntervalMs(length: number): number {
  return Math.min(
    LIVE_STREAM_MAX_INTERVAL_MS,
    Math.max(LIVE_STREAM_INTERVAL_MS, length / LIVE_STREAM_CHARS_PER_MS),
  );
}

interface LiveTurnRef {
  readonly organizationId: string;
  readonly threadId: string;
}

/** A turn opened its generation row (committed). */
export interface LiveTurnOpened extends LiveTurnRef {
  readonly kind: 'opened';
  /** The assistant placeholder the turn streams into. */
  readonly messageId: string;
  /** The row's `updated_at_ms` at the open. */
  readonly updatedAt: number;
}

/** The turn's streamed text and reasoning so far. */
export interface LiveTurnProgress extends LiveTurnRef {
  readonly kind: 'progress';
  readonly messageId: string | null;
  readonly text: string;
  readonly reasoning: string;
  /** The cancel flag as the store last read it. */
  readonly cancelRequested: boolean;
  /** The store's clock for this state: the row's `updated_at_ms` when the
   * event rode a write, the same clock, strictly later, when it did not. */
  readonly updatedAt: number;
}

/** The turn's settled parts so far (a tool step). */
export interface LiveTurnParts extends LiveTurnRef {
  readonly kind: 'parts';
  readonly messageId: string;
  readonly parts: readonly unknown[];
  readonly updatedAt: number;
}

/** The turn ended and its generation row is gone (committed). */
export interface LiveTurnEnded extends LiveTurnRef {
  readonly kind: 'ended';
  /** The placeholder the turn settled, when the store knew it. */
  readonly messageId: string | null;
}

export type LiveTurnEvent =
  | LiveTurnOpened
  | LiveTurnProgress
  | LiveTurnParts
  | LiveTurnEnded;

type LiveTurnListener = (event: LiveTurnEvent) => void;

const listeners = new Set<LiveTurnListener>();

/** Hand one event to every listener of this process. A listener that throws
 * is logged and never fails the turn that published. */
export function publishLiveTurnEvent(event: LiveTurnEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.warn(
        `[chat] a live progress listener failed on ${event.kind} for thread ${event.threadId}:`,
        error,
      );
    }
  }
}

/** Listen to this process's live turns; the returned function stops it. */
export function subscribeLiveTurnEvents(
  listener: LiveTurnListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether anything listens — so a store without a lane spends nothing. */
export function hasLiveTurnListeners(): boolean {
  return listeners.size > 0;
}

/** What a turn's text event carries, before its clock. */
export interface LiveTurnText extends LiveTurnRef {
  readonly messageId: string | null;
  readonly text: string;
  readonly reasoning: string;
  readonly cancelRequested: boolean;
}

/**
 * One turn's publisher — the turn store holds one for the turn it writes.
 *
 * It owns the turn's clock: {@link LiveTurnPublisher.stamp} is strictly
 * increasing, and the store stamps its progress writes with it, so an event
 * and the row it rode on carry the same `updatedAt` and an in-process step
 * between two writes is ordered after the first and before the second. A
 * reader that has the newer of the two keeps it, whichever path brought it.
 */
export interface LiveTurnPublisher {
  /** The turn's clock, in epoch milliseconds, strictly increasing. */
  stamp(): number;
  /** The turn's generation row was committed. */
  opened(event: Omit<LiveTurnOpened, 'kind'>): void;
  /**
   * The text so far. `rowAt` says the state is what the row is being written
   * with, at that `updated_at_ms` — published at once; without it the state
   * is the stream's own step, published on {@link liveStreamIntervalMs}'s
   * pace (the first words at once, a step that waits sent when its gap
   * ends).
   */
  progress(state: LiveTurnText, rowAt?: number): void;
  /** The turn's settled parts were written, with that `updated_at_ms`. */
  parts(event: Omit<LiveTurnParts, 'kind'>): void;
  /** The turn's generation row was deleted (committed). */
  ended(event: LiveTurnRef): void;
  /** The turn is over however it ended — its end committed or not: no
   * further step of it is published, a step waiting for its gap included. */
  close(): void;
}

export function createLiveTurnPublisher(
  now: () => number = Date.now,
): LiveTurnPublisher {
  let clock = 0;
  let messageId: string | null = null;
  /** What the last event carried, and when (wall clock) it went. */
  let published: LiveTurnText | null = null;
  let publishedAt = 0;
  /** A step that waits for its gap, and the timer that sends it. */
  let waiting: LiveTurnText | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;

  const stamp = (): number => {
    clock = Math.max(now(), clock + 1);
    return clock;
  };

  const cancelWaiting = (): void => {
    waiting = null;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const send = (state: LiveTurnText, updatedAt: number): void => {
    cancelWaiting();
    published = state;
    publishedAt = now();
    publishLiveTurnEvent({ kind: 'progress', ...state, updatedAt });
  };

  const sameAs = (state: LiveTurnText, other: LiveTurnText | null): boolean =>
    other !== null &&
    other.text === state.text &&
    other.reasoning === state.reasoning &&
    other.messageId === state.messageId &&
    other.cancelRequested === state.cancelRequested;

  return {
    stamp,

    opened(event) {
      messageId = event.messageId;
      clock = Math.max(clock, event.updatedAt);
      over = false;
      cancelWaiting();
      published = {
        organizationId: event.organizationId,
        threadId: event.threadId,
        messageId: event.messageId,
        text: '',
        reasoning: '',
        cancelRequested: false,
      };
      publishedAt = now();
      publishLiveTurnEvent({ kind: 'opened', ...event });
    },

    progress(input, rowAt) {
      if (over || !hasLiveTurnListeners()) return;
      const state: LiveTurnText = {
        ...input,
        messageId: input.messageId ?? messageId,
      };
      if (state.messageId !== null) messageId = state.messageId;
      // A write moves the row's clock even when the text did not change:
      // the event says so, and a reader that already has the text only
      // takes the newer clock (`generation-watch.ts`).
      if (rowAt !== undefined) {
        send(state, rowAt);
        return;
      }
      if (sameAs(state, waiting ?? published)) return;
      const firstWords =
        (published === null ||
          (published.text === '' && published.reasoning === '')) &&
        (state.text !== '' || state.reasoning !== '');
      const gapMs = liveStreamIntervalMs(
        state.text.length + state.reasoning.length,
      );
      const elapsed = now() - publishedAt;
      if (firstWords || elapsed >= gapMs) {
        send(state, stamp());
        return;
      }
      waiting = state;
      if (timer === undefined) {
        timer = setTimeout(
          () => {
            timer = undefined;
            const due = waiting;
            if (due !== null && !over) send(due, stamp());
          },
          Math.max(0, gapMs - elapsed),
        );
        timer.unref?.();
      }
    },

    parts(event) {
      if (event.messageId !== '') messageId = event.messageId;
      if (over || !hasLiveTurnListeners()) return;
      publishLiveTurnEvent({ kind: 'parts', ...event });
    },

    ended(event) {
      over = true;
      cancelWaiting();
      publishLiveTurnEvent({ kind: 'ended', ...event, messageId });
    },

    close() {
      over = true;
      cancelWaiting();
    },
  };
}
