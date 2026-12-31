import type { TaskAgentReviewReceipt } from '@tale/shared/schemas/task-review';
import { describe, expect, it } from 'vitest';

import type { ProjectDay } from '../../../lib/shared/project-metrics.ts';
import {
  foldProjectTaskMetrics,
  type MetricsActivityRow,
  type MetricsTaskRow,
  type ProjectMetricsSources,
} from './metrics.ts';

/**
 * The read-time fold behind a project's metrics: every figure derives from the
 * project's rows, and the board at a day's end is a backwards replay of status
 * and archive changes — exact for every day, not a snapshot of the day it is
 * read. Pinned here on a hand-built week so a change to the bucketing, the
 * cycle-time clock, or the replay shows up as a number.
 */

const T = (month: number, day: number, hour = 0): number =>
  Date.UTC(2026, month - 1, day, hour);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = T(9, 27, 12);
const WEEK = { from: '2026-09-21', to: '2026-09-27' };
/** The week and the one before it, day by day. */
const FORTNIGHT = { from: '2026-09-14', to: '2026-09-27' };

function task(
  overrides: Partial<MetricsTaskRow> & { id: string },
): MetricsTaskRow {
  return {
    status: 'todo',
    assigneeType: null,
    createdAt: T(9, 1),
    claimedAt: null,
    dueDate: null,
    statusChangedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

function moved(
  taskId: string,
  from: string,
  to: string,
  at: number,
  actorType: 'user' | 'agent' = 'user',
): MetricsActivityRow {
  return {
    taskId,
    action: 'status.changed',
    fromValue: from,
    toValue: to,
    actorType,
    createdAt: at,
  };
}

function created(taskId: string, at: number): MetricsActivityRow {
  return {
    taskId,
    action: 'created',
    fromValue: null,
    toValue: 'todo',
    actorType: 'user',
    createdAt: at,
  };
}

const agentChangesReceipt: TaskAgentReviewReceipt = {
  taskId: 't-a',
  approvalId: 'approval-1',
  runId: 'implementation-run',
  reviewer: { kind: 'agent', agentId: 'independent-reviewer' },
  issuerRunId: 'reviewer-run',
  evidenceRevision: 'a'.repeat(64),
  decision: 'request_changes',
  status: 'todo',
  feedbackCommentId: 'feedback-1',
  evidence: {
    checks: [{ name: 'Focus', outcome: 'failed', details: 'Focus is lost.' }],
    pullRequests: [],
  },
  decidedAt: T(9, 23, 12),
};

function agentChanges(
  overrides: Partial<MetricsActivityRow> = {},
): MetricsActivityRow {
  return {
    taskId: agentChangesReceipt.taskId,
    action: 'review.responded',
    fromValue: null,
    toValue: JSON.stringify(agentChangesReceipt),
    actorType: 'agent',
    createdAt: agentChangesReceipt.decidedAt,
    ...overrides,
  };
}

/** A week on one board: an agent task sent back once and then approved, a
 *  long-overdue human task nobody touches, a task archived the day it was
 *  filed, a task done straight from Todo, and a claimed task. */
function week(): ProjectMetricsSources {
  return {
    tasks: [
      task({
        id: 't-a',
        status: 'done',
        assigneeType: 'agent',
        createdAt: T(9, 20, 9),
        statusChangedAt: T(9, 25, 12),
      }),
      task({
        id: 't-b',
        status: 'in_progress',
        assigneeType: 'user',
        createdAt: T(9, 10),
        dueDate: T(9, 15),
        statusChangedAt: T(9, 10, 8),
      }),
      task({
        id: 't-c',
        status: 'backlog',
        createdAt: T(9, 26, 8),
        archivedAt: T(9, 26, 20),
      }),
      task({
        id: 't-d',
        status: 'done',
        assigneeType: 'user',
        createdAt: T(9, 22, 8),
        statusChangedAt: T(9, 22, 9),
      }),
      task({
        id: 't-e',
        status: 'done',
        assigneeType: 'user',
        createdAt: T(9, 21, 8),
        claimedAt: T(9, 21, 9),
        statusChangedAt: T(9, 21, 12),
      }),
    ],
    activity: [
      created('t-a', T(9, 20, 9)),
      moved('t-a', 'todo', 'in_progress', T(9, 21, 10)),
      moved('t-a', 'in_progress', 'in_review', T(9, 22, 10), 'agent'),
      moved('t-a', 'in_review', 'in_progress', T(9, 23, 10)),
      moved('t-a', 'in_progress', 'in_review', T(9, 24, 10), 'agent'),
      moved('t-a', 'in_review', 'done', T(9, 25, 12)),
      created('t-c', T(9, 26, 8)),
      created('t-d', T(9, 22, 8)),
      moved('t-d', 'todo', 'done', T(9, 22, 9)),
      created('t-e', T(9, 21, 8)),
      moved('t-e', 'todo', 'in_progress', T(9, 21, 10)),
      moved('t-e', 'in_progress', 'done', T(9, 21, 12)),
    ],
    firstInProgressAt: new Map([
      ['t-a', T(9, 21, 10)],
      ['t-e', T(9, 21, 10)],
    ]),
    runs: [
      { status: 'settled', startedAt: T(9, 25, 13) },
      { status: 'failed', startedAt: T(9, 25, 14) },
      { status: 'settled', startedAt: T(9, 1) },
    ],
    reviewsPassedAt: [T(9, 25, 12)],
    questionsAt: [T(9, 24, 11)],
    capped: false,
  };
}

describe('foldProjectTaskMetrics', () => {
  const result = foldProjectTaskMetrics(week(), WEEK);
  const days = new Map(
    foldProjectTaskMetrics(week(), FORTNIGHT).series.map((row) => [
      row.day,
      row,
    ]),
  );
  const day = (key: string): ProjectDay => {
    const found = days.get(key);
    if (found === undefined) throw new Error(`no day ${key}`);
    return found;
  };

  it('answers one row per UTC day of the range, the same however long it is', () => {
    expect(result.series.map((row) => row.day)).toEqual([
      '2026-09-21',
      '2026-09-22',
      '2026-09-23',
      '2026-09-24',
      '2026-09-25',
      '2026-09-26',
      '2026-09-27',
    ]);
    expect(result.series).toEqual([...days.values()].slice(7));
  });

  it('adds the days before up for the comparison', () => {
    // t-a was filed on the 20th; the run of the 1st is in neither.
    expect(result.previous).toEqual({
      created: 1,
      completed: 0,
      completedByAgents: 0,
      cancelled: 0,
      cycleMs: 0,
      cycleCount: 0,
      agentRuns: 0,
      agentRunsFailed: 0,
      reviewsPassed: 0,
      changesRequested: 0,
      questions: 0,
    });
  });

  it('takes a task filed as done for a created one, never a finished one', () => {
    const filed = { ...created('t-x', T(9, 24)), toValue: 'done' };
    const counted = foldProjectTaskMetrics(
      {
        ...week(),
        tasks: [task({ id: 't-x', status: 'done', createdAt: T(9, 24) })],
        activity: [filed],
      },
      WEEK,
    );
    expect(counted.series[3]).toMatchObject({ created: 1, completed: 0 });
  });

  it('counts creations and completions on the day they happened, by assignee kind', () => {
    expect(day('2026-09-20').created).toBe(1);
    expect(day('2026-09-26').created).toBe(1);
    expect(day('2026-09-25')).toMatchObject({
      completed: 1,
      completedByAgents: 1,
    });
    expect(day('2026-09-22')).toMatchObject({
      created: 1,
      completed: 1,
      completedByAgents: 0,
    });
    expect(day('2026-09-21')).toMatchObject({
      created: 1,
      completed: 1,
    });
  });

  it('clocks cycle time from the first move into In progress, or the earlier claim', () => {
    // t-a: in progress 21st 10:00 → done 25th 12:00.
    expect(day('2026-09-25')).toMatchObject({
      cycleCount: 1,
      cycleMs: 4 * DAY + 2 * HOUR,
    });
    // t-e: claimed 09:00 beats the 10:00 move → 3h to done at 12:00.
    expect(day('2026-09-21')).toMatchObject({
      cycleCount: 1,
      cycleMs: 3 * HOUR,
    });
    // t-d went Todo → Done: no cycle time.
    expect(day('2026-09-22')).toMatchObject({
      cycleCount: 0,
      cycleMs: 0,
    });
  });

  it('reads a person sending a task back out of review as changes requested', () => {
    expect(day('2026-09-23').changesRequested).toBe(1);
    // The agent's own moves into review are not interventions.
    expect(day('2026-09-22').changesRequested).toBe(0);
    expect(day('2026-09-24').changesRequested).toBe(0);
    expect(day('2026-09-25').reviewsPassed).toBe(1);
    expect(day('2026-09-24').questions).toBe(1);
  });

  it('counts a native agent verdict once alongside a human send-back', () => {
    const counted = foldProjectTaskMetrics(
      {
        ...week(),
        activity: [
          moved('t-b', 'in_review', 'in_progress', T(9, 23, 9)),
          moved('t-a', 'in_review', 'todo', T(9, 23, 12), 'agent'),
          agentChanges(),
        ],
      },
      WEEK,
    );
    expect(
      counted.series.find((row) => row.day === '2026-09-23')?.changesRequested,
    ).toBe(2);
  });

  it.each<[string, MetricsActivityRow]>([
    [
      'agent withdrawal to To do',
      moved('t-a', 'in_review', 'todo', T(9, 23), 'agent'),
    ],
    [
      'agent restart',
      moved('t-a', 'in_review', 'in_progress', T(9, 23), 'agent'),
    ],
    [
      'agent submission',
      moved('t-a', 'in_progress', 'in_review', T(9, 23), 'agent'),
    ],
    ['human approval', moved('t-a', 'in_review', 'done', T(9, 23))],
    ['human cancellation', moved('t-a', 'in_review', 'cancelled', T(9, 23))],
    ['human no-op', moved('t-a', 'in_review', 'in_review', T(9, 23))],
    ['other task receipt', agentChanges({ taskId: 't-b' })],
    ['wrong action', agentChanges({ action: 'assignee.changed' })],
    ['wrong actor', agentChanges({ actorType: 'user' })],
    ['null receipt', agentChanges({ toValue: null })],
    ['malformed JSON', agentChanges({ toValue: '{' })],
    ['untyped prose', agentChanges({ toValue: 'Changes requested' })],
    [
      'incomplete receipt',
      agentChanges({
        toValue: JSON.stringify({ decision: 'request_changes' }),
      }),
    ],
    [
      'agent approval',
      agentChanges({
        toValue: JSON.stringify({
          ...agentChangesReceipt,
          decision: 'approve',
          status: 'done',
        }),
      }),
    ],
    [
      'mismatched status',
      agentChanges({
        toValue: JSON.stringify({ ...agentChangesReceipt, status: 'done' }),
      }),
    ],
  ])('does not count %s as requested changes', (_description, activity) => {
    const counted = foldProjectTaskMetrics(
      { ...week(), activity: [activity] },
      WEEK,
    );
    expect(
      counted.series.reduce((total, row) => total + row.changesRequested, 0),
    ).toBe(0);
  });

  it('counts a run on the day it started', () => {
    expect(day('2026-09-25')).toMatchObject({
      agentRuns: 2,
      agentRunsFailed: 1,
    });
    // The run from the 1st predates the range: ignored, never mis-bucketed.
    const seen = [...days.values()].reduce(
      (sum, row) => sum + row.agentRuns,
      0,
    );
    expect(seen).toBe(2);
  });

  it('replays the status changes into exact end-of-day counts', () => {
    // 14th: only t-b exists, in progress since the 10th; its due date (15th
    // 00:00) has not passed at that day's end.
    expect(day('2026-09-14')).toMatchObject({
      open: { backlog: 0, todo: 0, in_progress: 1, in_review: 0 },
      overdue: 0,
      stale: 1,
    });
    expect(day('2026-09-15').overdue).toBe(1);
    // 20th: t-a filed (todo), t-b still in progress.
    expect(day('2026-09-20').open).toEqual({
      backlog: 0,
      todo: 1,
      in_progress: 1,
      in_review: 0,
    });
    // 21st: t-a moved into progress at 10:00 — not stale by that evening;
    // t-e is done by then and drops out.
    expect(day('2026-09-21')).toMatchObject({
      open: { backlog: 0, todo: 0, in_progress: 2, in_review: 0 },
      stale: 1,
    });
    // 22nd: t-a in review; t-d done the same morning never shows as open.
    expect(day('2026-09-22').open).toEqual({
      backlog: 0,
      todo: 0,
      in_progress: 1,
      in_review: 1,
    });
    // 23rd: sent back to In progress at 10:00 — moved that day, not stale.
    expect(day('2026-09-23')).toMatchObject({
      open: { backlog: 0, todo: 0, in_progress: 2, in_review: 0 },
      stale: 1,
    });
    expect(day('2026-09-24').open).toEqual({
      backlog: 0,
      todo: 0,
      in_progress: 1,
      in_review: 1,
    });
    // 25th on: t-a is done; 26th: t-c was archived before the day ended.
    expect(day('2026-09-25').open).toEqual({
      backlog: 0,
      todo: 0,
      in_progress: 1,
      in_review: 0,
    });
    expect(day('2026-09-26').open).toEqual({
      backlog: 0,
      todo: 0,
      in_progress: 1,
      in_review: 0,
    });
    expect(day('2026-09-27')).toMatchObject({
      overdue: 1,
      stale: 1,
    });
  });

  it.each([
    [
      'restore today',
      null,
      [
        ['archived', T(9, 24, 10)],
        ['restored', NOW],
      ],
      [1, 1, 1, 0, 0, 0, 1],
    ],
    ['archive today', NOW, [['archived', NOW]], [1, 1, 1, 1, 1, 1, 0]],
    [
      'restore and rearchive today',
      NOW,
      [
        ['archived', T(9, 24, 10)],
        ['restored', NOW - HOUR],
        ['archived', NOW],
      ],
      [1, 1, 1, 0, 0, 0, 0],
    ],
    [
      'multiple intervals',
      null,
      [
        ['archived', T(9, 22)],
        ['restored', T(9, 24)],
        ['archived', T(9, 25)],
        ['restored', NOW],
      ],
      [1, 0, 0, 1, 0, 0, 1],
    ],
    [
      'archive at midnight',
      T(9, 24),
      [['archived', T(9, 24)]],
      [1, 1, 1, 0, 0, 0, 0],
    ],
    [
      'restore at midnight',
      null,
      [
        ['archived', T(9, 22)],
        ['restored', T(9, 24)],
      ],
      [1, 0, 0, 1, 1, 1, 1],
    ],
  ] as Array<[string, number | null, Array<[string, number]>, number[]]>)(
    'replays %s into its proper UTC date windows',
    (_description, archivedAt, events, expected) => {
      const counted = foldProjectTaskMetrics(
        {
          ...week(),
          tasks: [
            task({ id: 'archive-task', createdAt: T(9, 21), archivedAt }),
          ],
          activity: events.map(([action, at]) =>
            Object.assign(created('archive-task', at), {
              action,
              toValue: null,
            }),
          ),
        },
        WEEK,
      );
      expect(counted.series.map((row) => row.open.todo)).toEqual(expected);
    },
  );

  it('replays archive intervals through every day of a longer range', () => {
    const counted = foldProjectTaskMetrics(
      {
        ...week(),
        tasks: [task({ id: 'archive-task' })],
        activity: [
          {
            ...created('archive-task', T(9, 18)),
            action: 'archived',
            toValue: null,
          },
          {
            ...created('archive-task', T(9, 24)),
            action: 'restored',
            toValue: null,
          },
        ],
      },
      FORTNIGHT,
    );
    expect(counted.series.map((row) => row.open.todo)).toEqual([
      1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1,
    ]);
  });

  it('keeps an archive interval that began before the range', () => {
    const counted = foldProjectTaskMetrics(
      {
        ...week(),
        tasks: [task({ id: 'archive-task' })],
        activity: [
          {
            ...created('archive-task', NOW),
            action: 'restored',
            toValue: null,
          },
        ],
      },
      WEEK,
    );
    expect(counted.series.map((row) => row.open.todo)).toEqual([
      0, 0, 0, 0, 0, 0, 1,
    ]);
  });

  it('shows the board of a range that is long over as it was then', () => {
    // Read later: everything since the 23rd is undone, the approval too.
    const past = foldProjectTaskMetrics(week(), {
      from: '2026-09-22',
      to: '2026-09-23',
    });
    expect(past.series.map((row) => row.open)).toEqual([
      day('2026-09-22').open,
      day('2026-09-23').open,
    ]);
  });

  it.each([
    ['archived', 'restored'],
    ['restored', 'archived'],
  ])(
    'undoes same-millisecond transitions independently of scan order: %s / %s',
    (first, second) => {
      const counted = foldProjectTaskMetrics(
        {
          ...week(),
          tasks: [task({ id: 'archive-task' })],
          activity: [first, second].map((action) =>
            Object.assign(created('archive-task', NOW), {
              action,
              toValue: null,
            }),
          ),
        },
        WEEK,
      );
      expect(counted.series.every((row) => row.open.todo === 1)).toBe(true);
    },
  );

  it('excludes every flow measure while archived without corrupting the status replay', () => {
    const counted = foldProjectTaskMetrics(
      {
        ...week(),
        tasks: [
          task({
            id: 'archive-task',
            status: 'in_review',
            dueDate: T(9, 20),
            statusChangedAt: NOW,
          }),
        ],
        activity: [
          moved('archive-task', 'todo', 'in_progress', T(9, 15)),
          {
            ...created('archive-task', T(9, 23)),
            action: 'archived',
            toValue: null,
          },
          {
            ...created('archive-task', NOW - HOUR),
            action: 'restored',
            toValue: null,
          },
          moved('archive-task', 'in_progress', 'in_review', NOW),
        ],
      },
      WEEK,
    );
    expect(counted.series[0]).toMatchObject({
      open: { in_progress: 1 },
      overdue: 1,
      stale: 1,
    });
    for (const row of counted.series.slice(2, -1)) {
      expect(row).toMatchObject({
        open: { backlog: 0, todo: 0, in_progress: 0, in_review: 0 },
        overdue: 0,
        stale: 0,
      });
    }
    expect(counted.series[6]).toMatchObject({
      open: { in_review: 1 },
      overdue: 1,
      stale: 0,
    });
  });

  it('answers zeros for every day of a project with no rows', () => {
    const empty = foldProjectTaskMetrics(
      {
        tasks: [],
        activity: [],
        firstInProgressAt: new Map(),
        runs: [],
        reviewsPassedAt: [],
        questionsAt: [],
        capped: false,
      },
      { from: '2026-08-29', to: '2026-09-27' },
    );
    expect(empty.series).toHaveLength(30);
    expect(
      empty.series.every(
        (row) =>
          row.created === 0 &&
          row.completed === 0 &&
          Object.values(row.open).every((count) => count === 0),
      ),
    ).toBe(true);
  });
});
