// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createLiveTurnPublisher,
  liveStreamIntervalMs,
  type LiveTurnEvent,
  subscribeLiveTurnEvents,
} from './live-progress.ts';

const TURN = { organizationId: 'o1', threadId: 't1' } as const;

/** Listeners a test left subscribed (a failed expectation skips its own
 * `stop`); each is stopped after the test so none leaks into the next. */
const subscribed: (() => void)[] = [];

function listen(): { events: LiveTurnEvent[]; stop: () => void } {
  const events: LiveTurnEvent[] = [];
  const stop = subscribeLiveTurnEvents((event) => events.push(event));
  subscribed.push(stop);
  return { events, stop };
}

function text(value: string, extra: { cancelRequested?: boolean } = {}) {
  return {
    ...TURN,
    messageId: null,
    text: value,
    reasoning: '',
    cancelRequested: extra.cancelRequested ?? false,
  };
}

function texts(events: readonly LiveTurnEvent[]): string[] {
  return events.flatMap((event) =>
    event.kind === 'progress' ? [event.text] : [],
  );
}

afterEach(() => {
  for (const stop of subscribed.splice(0)) stop();
  vi.useRealTimers();
});

describe('liveStreamIntervalMs', () => {
  it('keeps a short reply at the shortest gap and caps a long one', () => {
    expect(liveStreamIntervalMs(0)).toBe(40);
    expect(liveStreamIntervalMs(1_000)).toBe(40);
    expect(liveStreamIntervalMs(4_000)).toBe(125);
    expect(liveStreamIntervalMs(1_000_000)).toBe(250);
  });
});

describe('createLiveTurnPublisher', () => {
  it('publishes the first words at once and a later step when its gap ends', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('Hel'));
    expect(texts(events)).toEqual(['Hel']);
    // Within the gap: held, then sent by the trailing timer, newest only.
    vi.advanceTimersByTime(10);
    live.progress(text('Hello'));
    live.progress(text('Hello wo'));
    expect(texts(events)).toEqual(['Hel']);
    vi.advanceTimersByTime(40);
    expect(texts(events)).toEqual(['Hel', 'Hello wo']);
    stop();
  });

  it('names the turn’s placeholder on every step and stamps a strictly rising clock', () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    const openedAt = live.stamp();
    live.opened({ ...TURN, messageId: 'm7', updatedAt: openedAt });
    live.progress(text('A'));
    // Two stamps in the same millisecond still order.
    live.progress(text('AB'), live.stamp());
    live.progress(text('ABC'), live.stamp());
    const progress = events.filter((event) => event.kind === 'progress');
    expect(progress.map((event) => event.messageId)).toEqual([
      'm7',
      'm7',
      'm7',
    ]);
    const clocks = [openedAt, ...progress.map((event) => event.updatedAt)];
    for (let i = 1; i < clocks.length; i += 1) {
      expect(clocks[i]).toBeGreaterThan(clocks[i - 1] ?? Infinity);
    }
    stop();
  });

  it('sends what the row is written with at once, even unchanged, so a reader takes its clock', () => {
    vi.useFakeTimers({ now: 3_000_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('Hi'));
    live.progress(text('Hi'), live.stamp());
    expect(texts(events)).toEqual(['Hi', 'Hi']);
    // A step the stream repeats is not sent again.
    live.progress(text('Hi'));
    vi.advanceTimersByTime(500);
    expect(texts(events)).toEqual(['Hi', 'Hi']);
    stop();
  });

  it('sends a changed cancel flag as a step of its own', () => {
    vi.useFakeTimers({ now: 4_000_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('Hi'));
    live.progress(text('Hi', { cancelRequested: true }));
    vi.advanceTimersByTime(40);
    const last = events.at(-1);
    expect(last?.kind === 'progress' && last.cancelRequested).toBe(true);
    stop();
  });

  it('publishes nothing after the end, a waiting step included', () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('A'));
    live.progress(text('AB'));
    live.ended(TURN);
    vi.advanceTimersByTime(500);
    live.progress(text('ABC'), live.stamp());
    expect(texts(events)).toEqual(['A']);
    expect(events.at(-1)).toEqual({ kind: 'ended', ...TURN, messageId: 'm1' });
    stop();
  });

  it('publishes no step once closed, whether or not its end was published', () => {
    vi.useFakeTimers({ now: 5_500_000 });
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('A'));
    live.progress(text('AB'));
    // The end's write failed: no `ended`, but the turn is over.
    live.close();
    vi.advanceTimersByTime(500);
    live.progress(text('ABC'));
    expect(texts(events)).toEqual(['A']);
    expect(events.map((event) => event.kind)).not.toContain('ended');
    stop();
  });

  it('spends nothing while no lane listens', () => {
    vi.useFakeTimers({ now: 6_000_000 });
    const live = createLiveTurnPublisher();
    live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() });
    live.progress(text('A'));
    live.progress(text('AB'));
    expect(vi.getTimerCount()).toBe(0);
    const { events, stop } = listen();
    live.progress(text('ABC'));
    expect(texts(events)).toEqual(['ABC']);
    stop();
  });

  it('keeps the turn going when a listener throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stopBroken = subscribeLiveTurnEvents(() => {
      throw new Error('broken lane');
    });
    subscribed.push(stopBroken);
    const { events, stop } = listen();
    const live = createLiveTurnPublisher();
    expect(() =>
      live.opened({ ...TURN, messageId: 'm1', updatedAt: live.stamp() }),
    ).not.toThrow();
    expect(events.map((event) => event.kind)).toEqual(['opened']);
    expect(warn).toHaveBeenCalled();
    stopBroken();
    stop();
    warn.mockRestore();
  });
});
