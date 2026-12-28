import {
  projectDispatchSchema,
  type ProjectDispatch,
  type ProjectDispatchGate,
} from '@tale/shared/schemas/project-dispatch';
import { describe, expect, it } from 'vitest';

import {
  applyGateReport,
  gateCandidates,
  gateGoverns,
  gateRecoverBelow,
  judgeDispatchStartFence,
  judgeGate,
  labelFilterSelects,
  COLUMN_TRAIL_LIMIT,
  readyOrigin,
  type ColumnTrailEntry,
  type GateState,
} from './dispatch-gates.ts';

const ci: ProjectDispatchGate = {
  key: 'ci',
  labels: ['ci'],
  holdAt: 20,
};

function state(fields: Partial<GateState> = {}): GateState {
  return {
    held: false,
    value: null,
    reason: null,
    reportedAt: 1_000,
    reportedBy: 'api-key:ci-watcher',
    lastStartAt: null,
    ...fields,
  };
}

describe('a gate holds the ready work it governs while an outside signal says so [TASK-R51]', () => {
  it('holds at its hold value and opens only below its recover value', () => {
    expect(gateRecoverBelow(ci)).toBe(10);
    expect(applyGateReport(ci, false, { value: 23 })).toEqual({ held: true });
    // Below the hold value but not below the recover value: still held.
    expect(applyGateReport(ci, true, { value: 14 })).toEqual({ held: true });
    expect(applyGateReport(ci, true, { value: 9 })).toEqual({ held: false });
    // Never held: a value between the two does not hold.
    expect(applyGateReport(ci, false, { value: 14 })).toEqual({ held: false });
    expect(
      applyGateReport({ ...ci, recoverBelow: 18 }, true, { value: 17 }),
    ).toEqual({ held: false });
  });

  it('takes a reported state as it is, and refuses a value on a gate that judges none', () => {
    const freeze: ProjectDispatchGate = { key: 'freeze' };
    expect(applyGateReport(freeze, false, { state: 'hold' })).toEqual({
      held: true,
    });
    expect(applyGateReport(freeze, true, { state: 'open' })).toEqual({
      held: false,
    });
    expect(applyGateReport(freeze, false, { value: 3 })).toEqual({
      refused: 'value_without_threshold',
    });
  });

  it('governs the work carrying one of its labels, or all ready work without labels', () => {
    expect(gateGoverns(ci, ['label-ci'], ['label-docs', 'label-ci'])).toBe(
      true,
    );
    expect(gateGoverns(ci, ['label-ci'], ['label-docs'])).toBe(false);
    expect(gateGoverns({ key: 'freeze' }, [], [])).toBe(true);
  });

  it('reads a report older than its stale window as stale, and then does what it declares', () => {
    const now = 1_000 + 601_000;
    expect(judgeGate(ci, state({ held: true }), 1_000 + 60_000)).toMatchObject({
      held: true,
      stale: false,
    });
    // Ten minutes by default: a held gate nobody repeats opens again.
    expect(judgeGate(ci, state({ held: true }), now)).toMatchObject({
      held: false,
      stale: true,
    });
    expect(
      judgeGate({ ...ci, whenStale: 'hold' }, state({ held: false }), now),
    ).toMatchObject({ held: true, stale: true });
    // Never reported: stale from the start.
    expect(judgeGate({ ...ci, whenStale: 'hold' }, undefined, 0)).toMatchObject(
      { held: true, stale: true },
    );
    expect(judgeGate(ci, undefined, 0)).toMatchObject({
      held: false,
      stale: true,
    });
  });

  it('spaces the starts of the work it governs', () => {
    const spaced = { ...ci, startSpacingSeconds: 1_800 };
    expect(
      judgeGate(spaced, state({ lastStartAt: 10_000 }), 20_000).spacedUntil,
    ).toBe(10_000 + 1_800_000);
    expect(
      judgeGate(spaced, state({ lastStartAt: 10_000 }), 1_810_000).spacedUntil,
    ).toBeNull();
    expect(
      judgeGate(ci, state({ lastStartAt: 10_000 }), 20_000).spacedUntil,
    ).toBeNull();
  });

  it('refuses a gate that recovers above its hold value, recovers without one, or repeats a key', () => {
    const dispatch: ProjectDispatch = {
      enabled: true,
      agents: ['scribe'],
      maxConcurrentRuns: 1,
      statuses: ['todo'],
      assignment: 'assigned',
    };
    expect(
      projectDispatchSchema.safeParse({
        ...dispatch,
        gates: [{ key: 'ci', holdAt: 10, recoverBelow: 12 }],
      }).success,
    ).toBe(false);
    expect(
      projectDispatchSchema.safeParse({
        ...dispatch,
        gates: [{ key: 'ci', recoverBelow: 12 }],
      }).success,
    ).toBe(false);
    expect(
      projectDispatchSchema.safeParse({
        ...dispatch,
        gates: [{ key: 'ci' }, { key: 'ci', holdAt: 5 }],
      }).success,
    ).toBe(false);
    expect(
      projectDispatchSchema.safeParse({ ...dispatch, gates: [ci] }).success,
    ).toBe(true);
  });

  it('leaves the work a held gate governs out of the pass and lets the rest take part', () => {
    const candidate = (taskId: string, labelIds: string[]) => ({
      taskId,
      assigneeAgentId: null,
      labelIds,
    });
    const result = gateCandidates({
      gates: [ci],
      states: new Map([['ci', state({ held: true, reportedAt: 0 })]]),
      gateLabelIds: new Map([['ci', ['label-ci']]]),
      candidates: [
        candidate('release-build', ['label-ci']),
        candidate('faq', []),
      ],
      now: 60_000,
    });
    expect(result.open.map((task) => task.taskId)).toEqual(['faq']);
    expect(result.held).toEqual([
      { taskId: 'release-build', agentId: null, reason: 'gate:ci' },
    ]);
  });

  it('lets one start of a spaced gate’s work through per spacing, the best-ranked first, without holding the rest', () => {
    const spaced: ProjectDispatchGate = {
      key: 'ci',
      labels: ['ci'],
      startSpacingSeconds: 1_800,
    };
    const candidate = (taskId: string, labelIds: string[]) => ({
      taskId,
      assigneeAgentId: null,
      labelIds,
    });
    const candidates = [
      candidate('build-1', ['label-ci']),
      candidate('build-2', ['label-ci']),
      candidate('faq', []),
    ];
    const gateLabelIds = new Map([['ci', ['label-ci']]]);
    const free = gateCandidates({
      gates: [spaced],
      states: new Map([['ci', state({ lastStartAt: 0 })]]),
      gateLabelIds,
      candidates,
      now: 1_800_000,
    });
    expect(free.open.map((task) => task.taskId)).toEqual(['build-1', 'faq']);
    expect(free.held).toEqual([
      { taskId: 'build-2', agentId: null, reason: 'gate_spacing' },
    ]);
    // Within the spacing, none of its work takes part; the rest still does.
    const spacing = gateCandidates({
      gates: [spaced],
      states: new Map([['ci', state({ lastStartAt: 1_000_000 })]]),
      gateLabelIds,
      candidates,
      now: 1_800_000,
    });
    expect(spacing.open.map((task) => task.taskId)).toEqual(['faq']);
  });
});

describe("a start by an agent or an automation honours the gates and the source filter of the agent's dispatch [TASK-R88]", () => {
  const fleet: ProjectDispatch = {
    enabled: true,
    agents: ['coder'],
    maxConcurrentRuns: 1,
    statuses: ['todo'],
    assignment: 'assigned',
    sources: [{ projectId: 'operations', labels: { include: ['repo:ops'] } }],
    gates: [{ key: 'live-config-lock', labels: ['repo:ops'] }],
    standingRoles: [
      {
        key: 'lead',
        taskId: 'decide',
        agentId: 'lead',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
    ],
  };
  // The task's board's labels by lower-cased name.
  const labels = new Map([['repo:ops', ['label-ops']]]);
  const held = new Map([['live-config-lock', state({ held: true })]]);
  const open = new Map([['live-config-lock', state({ held: false })]]);
  const fence = (args: {
    config?: ProjectDispatch;
    task: {
      id: string;
      projectId: string;
      labelIds: string[];
      /** The task's column (default: To do). */
      status?: string;
      readyOrigin?: string | null;
    };
    states?: ReadonlyMap<string, GateState>;
    now?: number;
  }) =>
    judgeDispatchStartFence({
      config: args.config ?? fleet,
      dispatchProjectId: 'fleet',
      task: { status: 'todo', ...args.task },
      states: args.states ?? open,
      labelIds: labels,
      now: args.now ?? 2_000,
    });

  it('holds a start on a served board while a gate that governs the task holds', () => {
    const task = { id: 't1', projectId: 'operations', labelIds: ['label-ops'] };
    expect(fence({ task, states: held })).toEqual({
      kind: 'held',
      gate: 'live-config-lock',
    });
    expect(fence({ task, states: open })).toBeNull();
  });

  it("holds a start on the dispatch's own board too", () => {
    const task = { id: 't2', projectId: 'fleet', labelIds: ['label-ops'] };
    expect(fence({ task, states: held })).toEqual({
      kind: 'held',
      gate: 'live-config-lock',
    });
  });

  it('leaves a task the gate does not govern alone, and a gate with no labels governs every task', () => {
    const task = { id: 't3', projectId: 'fleet', labelIds: [] };
    expect(fence({ task, states: held })).toBeNull();
    const freeze: ProjectDispatch = {
      ...fleet,
      gates: [{ key: 'freeze', whenStale: 'open' }],
    };
    expect(
      fence({
        config: freeze,
        task,
        states: new Map([['freeze', state({ held: true })]]),
      }),
    ).toEqual({ kind: 'held', gate: 'freeze' });
  });

  it('judges a stale gate as it declares, the way the pass does', () => {
    const task = { id: 't4', projectId: 'fleet', labelIds: ['label-ops'] };
    const staleHold: ProjectDispatch = {
      ...fleet,
      gates: [
        { key: 'live-config-lock', labels: ['repo:ops'], whenStale: 'hold' },
      ],
    };
    const staleOpen: ProjectDispatch = {
      ...fleet,
      gates: [
        { key: 'live-config-lock', labels: ['repo:ops'], whenStale: 'open' },
      ],
    };
    // Never reported: stale.
    expect(fence({ config: staleHold, task, states: new Map() })).toEqual({
      kind: 'held',
      gate: 'live-config-lock',
    });
    expect(fence({ config: staleOpen, task, states: new Map() })).toBeNull();
  });

  it("refuses a served board's task its source's label filter does not select", () => {
    expect(
      fence({ task: { id: 't5', projectId: 'operations', labelIds: [] } }),
    ).toEqual({ kind: 'filtered', by: 'labels' });
    const excluding: ProjectDispatch = {
      ...fleet,
      gates: [],
      sources: [{ projectId: 'operations', labels: { exclude: ['repo:ops'] } }],
    };
    expect(
      fence({
        config: excluding,
        task: { id: 't6', projectId: 'operations', labelIds: ['label-ops'] },
      }),
    ).toEqual({ kind: 'filtered', by: 'labels' });
    // The filter is the source's: the dispatch's own board is not filtered.
    expect(
      fence({ task: { id: 't7', projectId: 'fleet', labelIds: [] } }),
    ).toBeNull();
  });

  it("refuses a served board's task in a ready-work column its source does not take from", () => {
    const task = {
      id: 't8',
      projectId: 'operations',
      labelIds: ['label-ops'],
    };
    // The source takes the dispatch's own columns: To do only.
    expect(fence({ task: { ...task, status: 'backlog' } })).toEqual({
      kind: 'filtered',
      by: 'status',
    });
    expect(fence({ task: { ...task, status: 'todo' } })).toBeNull();
    // A source's own columns take precedence over the dispatch's.
    const backlogToo: ProjectDispatch = {
      ...fleet,
      sources: [
        {
          projectId: 'operations',
          statuses: ['todo', 'backlog'],
          labels: { include: ['repo:ops'] },
        },
      ],
    };
    expect(
      fence({ config: backlogToo, task: { ...task, status: 'backlog' } }),
    ).toBeNull();
    // Work already under way, or in review, is not ready work: it is not
    // judged by column, so a restart or a repair still reaches it.
    expect(fence({ task: { ...task, status: 'in_progress' } })).toBeNull();
    expect(fence({ task: { ...task, status: 'in_review' } })).toBeNull();
    // The dispatch's own board is not filtered by column.
    expect(
      fence({ task: { ...task, projectId: 'fleet', status: 'backlog' } }),
    ).toBeNull();
    // The label filter is judged first.
    expect(
      fence({ task: { ...task, labelIds: [], status: 'backlog' } }),
    ).toEqual({ kind: 'filtered', by: 'labels' });
  });

  it("judges a task an automation carried into work by the column it waited in, so a move cannot dodge the source's columns", () => {
    const task = {
      id: 't9',
      projectId: 'operations',
      labelIds: ['label-ops'],
      status: 'in_progress',
    };
    // Backlog, which the source does not take from, then an automation's
    // move into In progress: refused as Backlog work.
    expect(fence({ task: { ...task, readyOrigin: 'backlog' } })).toEqual({
      kind: 'filtered',
      by: 'status',
    });
    expect(fence({ task: { ...task, readyOrigin: 'todo' } })).toBeNull();
    // A person put it In progress: work under way.
    expect(fence({ task: { ...task, readyOrigin: 'in_progress' } })).toBeNull();
    // Created straight into work by an automation: no column anyone chose,
    // so only a source that takes every ready-work column takes it.
    expect(fence({ task: { ...task, readyOrigin: null } })).toEqual({
      kind: 'filtered',
      by: 'status',
    });
    const everyColumn: ProjectDispatch = {
      ...fleet,
      sources: [
        {
          projectId: 'operations',
          statuses: ['todo', 'backlog'],
          labels: { include: ['repo:ops'] },
        },
      ],
    };
    expect(
      fence({ config: everyColumn, task: { ...task, readyOrigin: null } }),
    ).toBeNull();
    // The dispatch's own board is never judged by column.
    expect(
      fence({
        task: { ...task, projectId: 'fleet', readyOrigin: 'backlog' },
      }),
    ).toBeNull();
  });

  it('reads the column a person last chose past the moves agents and automations made since', () => {
    const user = (
      action: ColumnTrailEntry['action'],
      fromValue: string | null,
      toValue: string,
    ): ColumnTrailEntry => ({ actorType: 'user', action, fromValue, toValue });
    const agent = (
      action: ColumnTrailEntry['action'],
      fromValue: string | null,
      toValue: string,
    ): ColumnTrailEntry => ({ actorType: 'agent', action, fromValue, toValue });
    // Nothing recorded, or a person's own move last: the current column.
    expect(readyOrigin([], 'in_progress')).toBe('in_progress');
    expect(
      readyOrigin(
        [user('status.changed', 'backlog', 'in_progress')],
        'in_progress',
      ),
    ).toBe('in_progress');
    // A person's Backlog, then an automation's moves through To do into In
    // progress: Backlog.
    expect(
      readyOrigin(
        [
          agent('status.changed', 'todo', 'in_progress'),
          agent('status.changed', 'backlog', 'todo'),
          user('status.changed', 'todo', 'backlog'),
          user('created', null, 'todo'),
        ],
        'in_progress',
      ),
    ).toBe('backlog');
    // Work the dispatch took from To do and an agent parked In review.
    expect(
      readyOrigin(
        [
          agent('status.changed', 'in_progress', 'in_review'),
          agent('status.changed', 'todo', 'in_progress'),
          agent('created', null, 'todo'),
        ],
        'in_review',
      ),
    ).toBe('todo');
    // Created straight into work by an automation: no column anyone chose.
    expect(
      readyOrigin([agent('created', null, 'in_progress')], 'in_progress'),
    ).toBeNull();
    // Automated moves alone, no person's move or creation behind them: a
    // column nobody chose, whatever the earliest move read left.
    expect(
      readyOrigin(
        [agent('status.changed', 'backlog', 'in_progress')],
        'in_progress',
      ),
    ).toBeNull();
    // An automation's Backlog → In progress, then more flips than the read
    // holds: the person's Backlog lies past it, and the earliest flip read
    // (out of To do) does not stand in for it.
    const flips = Array.from({ length: COLUMN_TRAIL_LIMIT }, (_, index) =>
      index % 2 === 0
        ? agent('status.changed', 'todo', 'in_progress')
        : agent('status.changed', 'in_progress', 'todo'),
    );
    expect(readyOrigin(flips, 'in_progress')).toBeNull();
    expect(
      fence({
        task: {
          id: 't9',
          projectId: 'operations',
          labelIds: ['label-ops'],
          status: 'in_progress',
          readyOrigin: readyOrigin(flips, 'in_progress'),
        },
      }),
    ).toEqual({ kind: 'filtered', by: 'status' });
  });

  it("never holds or filters a standing role's task", () => {
    expect(
      fence({
        task: { id: 'decide', projectId: 'fleet', labelIds: ['label-ops'] },
        states: held,
      }),
    ).toBeNull();
  });

  it("selects by label as the pass's candidate read does", () => {
    expect(labelFilterSelects(undefined, labels, [])).toBe(true);
    expect(
      labelFilterSelects({ include: ['REPO:OPS'] }, labels, ['label-ops']),
    ).toBe(true);
    // A name the board does not show matches nothing.
    expect(
      labelFilterSelects({ include: ['missing'] }, labels, ['label-ops']),
    ).toBe(false);
    expect(
      labelFilterSelects({ exclude: ['missing'] }, labels, ['label-ops']),
    ).toBe(true);
    expect(
      labelFilterSelects(
        { include: ['repo:ops'], exclude: ['repo:ops'] },
        labels,
        ['label-ops'],
      ),
    ).toBe(false);
  });
});
