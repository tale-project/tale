import { describe, expect, test } from 'bun:test';

import { lockHolderReport } from './lock-holder';

/** A pid no process holds: far above any real pid_max default. */
const DEAD_PID = 2_000_000_000;

describe('lockHolderReport', () => {
  test('a live lock holder is not stale', () => {
    expect(
      lockHolderReport({
        pid: process.pid,
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toEqual({
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
      stale: false,
    });
  });

  test('a lock whose process no longer runs is stale', () => {
    expect(
      lockHolderReport({
        pid: DEAD_PID,
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toEqual({
      pid: DEAD_PID,
      startedAt: '2026-01-01T00:00:00.000Z',
      stale: true,
    });
  });
});
