import type { TransactionSql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { emitHintInTx } from '../../realtime/outbox.ts';
import { createAuditLog } from '../audit_logs/service.ts';
import { notifyTaskAssigned } from '../collab/service.ts';
import { updateAgentTaskMetadata } from './agent-metadata.ts';
import type { TaskRow } from './service.ts';

vi.mock('../audit_logs/service.ts', () => ({ createAuditLog: vi.fn() }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx: vi.fn() }));
vi.mock('../collab/service.ts', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  notifyTaskAssigned: vi.fn(),
}));

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'task',
    organizationId: 'org',
    projectId: 'project',
    title: 'Triage',
    description: null,
    attachments: null,
    outputs: null,
    number: 1,
    status: 'todo',
    priority: null,
    labelIds: [],
    assigneeType: null,
    assigneeId: null,
    reviewerUserId: 'reviewer',
    reviewerAgentId: null,
    parentTaskId: null,
    commentCount: 0,
    rank: 'a0',
    externalSystem: null,
    externalId: null,
    externalUrl: null,
    threadId: null,
    discussionThreadId: null,
    sourceDiscussionThreadId: null,
    startDate: null,
    startNotifiedAt: null,
    dueDate: null,
    slaLevel: null,
    slaLevelAt: null,
    statusChangedAt: null,
    totalCostCents: 21,
    agentRunCount: 4,
    lastAgentRunAt: 100,
    claimedAt: null,
    completedAt: null,
    externalClosedAt: null,
    repeat: null,
    repeatNextTaskId: null,
    repeatContinued: false,
    createdBy: 'person',
    createdByType: 'user',
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  };
}

/** Actual domain writers over a statement-recording database; only external
 * audit/notification/outbox sinks are inert. Real rollback and contention
 * are proved by the companion Postgres integration lane. */
function fixture(
  options: {
    task?: Partial<TaskRow>;
    missing?: boolean;
    archivedProject?: boolean;
    pendingReview?: boolean;
    live?: 'agent' | 'automation';
    invalidAgent?: boolean;
    /** The project's links, `[blocker, blocked]` each. */
    links?: readonly (readonly [string, string])[];
    /** The other tasks of the task's own project. */
    others?: readonly {
      id: string;
      archived?: boolean;
      reviewContext?: boolean;
    }[];
  } = {},
) {
  const task = taskRow(options.task);
  const links = [...(options.links ?? [])];
  const others = options.others ?? [];
  const statements: { text: string; values: unknown[] }[] = [];
  const named = (values: unknown[]) =>
    values.find((value): value is string[] => Array.isArray(value)) ?? [];
  const tag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replaceAll(/\s+/g, ' ').trim();
    statements.push({ text, values });
    if (text.startsWith('INSERT INTO app.task_dependencies')) {
      links.push([String(values[2]), String(values[3])]);
      return Object.assign([], { count: 1 });
    }
    if (text.startsWith('DELETE FROM app.task_dependencies')) {
      const at = links.findIndex(
        ([blocker, blocked]) => blocker === values[0] && blocked === values[1],
      );
      if (at !== -1) links.splice(at, 1);
      return Object.assign([], { count: at === -1 ? 0 : 1 });
    }
    if (text.includes('FROM app.task_dependencies dep'))
      return links
        .filter(([, blocked]) => blocked === values[0])
        .map(([blocker]) => ({
          taskId: blocker,
          number: null,
          title: `Title of ${blocker}`,
          status: 'todo',
          archived: others.find(({ id }) => id === blocker)?.archived === true,
        }));
    if (text.includes('FROM app.task_dependencies WHERE blocked_task_id'))
      return links
        .filter(
          ([blocker, blocked]) =>
            blocked === values[0] && named(values).includes(blocker),
        )
        .map(([blockerTaskId]) => ({ blockerTaskId }));
    if (text.includes('FROM app.task_dependencies WHERE project_id'))
      return links.map(([blockerTaskId, blockedTaskId]) => ({
        blockerTaskId,
        blockedTaskId,
      }));
    if (text.includes('review_context AS "reviewContext" FROM app.tasks'))
      return [{ id: task.id }, ...others]
        .filter(({ id }) => named(values).includes(id))
        .map((row) =>
          Object.assign({ archived: false, reviewContext: false }, row),
        );
    if (text.startsWith('SELECT ? FROM app.tasks'))
      return options.missing ? [] : [{ ...task }];
    if (text.startsWith('SELECT ? FROM app.projects'))
      return [
        {
          id: 'project',
          organizationId: 'org',
          teamId: null,
          sharedWithTeamIds: [],
          teamIds: [],
          archivedAt: options.archivedProject ? 1 : null,
        },
      ];
    if (text.includes('FROM app.approvals'))
      return options.pendingReview
        ? [
            {
              id: 'review',
              metadata: { requestedFor: 'reviewer' },
              createdAt: 1,
            },
          ]
        : [];
    if (text.includes('FROM app.project_agents'))
      return options.invalidAgent ? [] : [{ id: values[0] }];
    if (text.includes('FROM app.project_agent_runs'))
      return options.live === 'agent' ? [{ id: 'live-agent' }] : [];
    if (text.includes('FROM app.automation_runs'))
      return options.live === 'automation' ? [{ id: 'live-automation' }] : [];
    if (text.startsWith('UPDATE app.tasks SET assignee_type')) {
      task.assigneeType = values[0] as TaskRow['assigneeType'];
      task.assigneeId = values[1] as string | null;
    }
    if (text.startsWith('UPDATE app.tasks SET title'))
      task.priority = values[2] as TaskRow['priority'];
    return [];
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- statement-recording postgres.js stand-in, no live effects
  const tx = Object.assign(tag, {
    unsafe: (value: string) => value,
    json: (value: unknown) => value,
  }) as unknown as TransactionSql;
  return {
    task,
    links,
    statements,
    tx,
    call: (patch: unknown, reachedProjectIds?: string[]) =>
      updateAgentTaskMetadata(tx, {
        organizationId: 'org',
        projectId: 'project',
        ...(reachedProjectIds !== undefined ? { reachedProjectIds } : {}),
        actorId: 'manager',
        patch,
      }),
  };
}

const combined = {
  taskId: 'task',
  priority: 'p1',
  agentId: 'worker',
  expected: { priority: null, assignee: null },
};
const activity = (statements: { text: string; values: unknown[] }[]) =>
  statements.filter((item) =>
    item.text.startsWith('INSERT INTO app.task_activity'),
  );

beforeEach(() => vi.clearAllMocks());

describe('agent metadata domain', () => {
  it('assigns and prioritizes through shared writers with agent audit and board hints', async () => {
    const f = fixture();
    expect(await f.call(combined)).toEqual({
      taskId: 'task',
      priority: 'p1',
      assigneeType: 'agent',
      assigneeId: 'worker',
      blockedBy: [],
      changed: true,
    });
    const lock = f.statements.findIndex(({ text }) =>
      text.startsWith('UPDATE app.tasks SET updated_at_ms = updated_at_ms'),
    );
    const liveRead = f.statements.findIndex(({ text }) =>
      text.includes('FROM app.project_agent_runs'),
    );
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(liveRead);
    expect(activity(f.statements).map((row) => row.values.slice(3, 8))).toEqual(
      [
        ['agent', 'manager', 'assignee.changed', null, 'worker'],
        ['agent', 'manager', 'priority.changed', '', 'p1'],
      ],
    );
    expect(vi.mocked(createAuditLog).mock.calls.map((call) => call[1])).toEqual(
      [
        expect.objectContaining({
          actorType: 'api',
          actorId: 'manager',
          metadata: { viaAgent: true, projectId: 'project' },
          newState: { assigneeType: 'agent', assigneeId: 'worker' },
        }),
        expect.objectContaining({
          actorType: 'api',
          actorId: 'manager',
          metadata: { viaAgent: true, projectId: 'project' },
          newState: { priority: 'p1' },
        }),
      ],
    );
    expect(notifyTaskAssigned).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        actorType: 'agent',
        actorId: 'manager',
        assigneeId: 'worker',
      }),
    );
    expect(emitHintInTx).toHaveBeenCalledTimes(2);
    expect(
      f.statements.some(({ text }) =>
        /INSERT INTO app\.(project_agent_runs|automation_runs)|app_jobs|UPDATE app\.approvals/.test(
          text,
        ),
      ),
    ).toBe(false);
    expect(f.task).toMatchObject({
      status: 'todo',
      reviewerUserId: 'reviewer',
      agentRunCount: 4,
      totalCostCents: 21,
    });
  });

  it('clears an owner and priority and attributes the unassignment to the manager', async () => {
    const f = fixture({
      task: { priority: 'p2', assigneeType: 'agent', assigneeId: 'worker' },
    });
    expect(
      await f.call({
        taskId: 'task',
        priority: null,
        agentId: null,
        expected: { priority: 'p2', assignee: { type: 'agent', id: 'worker' } },
      }),
    ).toEqual({
      taskId: 'task',
      priority: null,
      assigneeType: null,
      assigneeId: null,
      blockedBy: [],
      changed: true,
    });
    expect(notifyTaskAssigned).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        assigneeType: null,
        assigneeId: null,
        previousAssigneeId: 'worker',
      }),
    );
  });

  it.each(['user', 'agent', 'app'] as const)(
    'intentionally transfers an idle %s owner without execution',
    async (type) => {
      const f = fixture({
        task: { assigneeType: type, assigneeId: 'previous' },
      });
      expect(
        await f.call({
          taskId: 'task',
          agentId: 'manager',
          expected: { assignee: { type, id: 'previous' } },
        }),
      ).toMatchObject({ assigneeId: 'manager', changed: true });
    },
  );

  it('matching no-op succeeds under live review without another change trail', async () => {
    const f = fixture({
      task: {
        status: 'in_review',
        priority: 'p1',
        assigneeType: 'agent',
        assigneeId: 'worker',
      },
      pendingReview: true,
      live: 'agent',
    });
    expect(
      await f.call({
        ...combined,
        expected: { priority: 'p1', assignee: { type: 'agent', id: 'worker' } },
      }),
    ).toMatchObject({ changed: false });
    expect(activity(f.statements)).toEqual([]);
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(emitHintInTx).not.toHaveBeenCalled();
  });

  it('priority alone preserves a pending human handoff and its owner', async () => {
    const f = fixture({
      task: {
        status: 'in_review',
        assigneeType: 'agent',
        assigneeId: 'worker',
      },
      pendingReview: true,
      live: 'agent',
    });
    await f.call({
      taskId: 'task',
      priority: 'p0',
      expected: { priority: null },
    });
    expect(f.task).toMatchObject({
      status: 'in_review',
      assigneeId: 'worker',
      reviewerUserId: 'reviewer',
      priority: 'p0',
    });
    expect(activity(f.statements).map((row) => row.values[5])).toEqual([
      'priority.changed',
    ]);
    expect(notifyTaskAssigned).not.toHaveBeenCalled();
    expect(
      f.statements.some(({ text }) =>
        /UPDATE app\.(approvals|project_agent_runs|automation_runs)/.test(text),
      ),
    ).toBe(false);
  });

  it.each([
    [{ live: 'agent' }, 'TASK_HAS_LIVE_RUN'],
    [{ live: 'automation' }, 'TASK_HAS_LIVE_RUN'],
    [{ pendingReview: true }, 'TASK_METADATA_OWNER_PROTECTED'],
    [{ task: { status: 'in_review' } }, 'TASK_METADATA_OWNER_PROTECTED'],
    [{ task: { status: 'done' } }, 'TASK_METADATA_OWNER_PROTECTED'],
    [{ task: { status: 'cancelled' } }, 'TASK_METADATA_OWNER_PROTECTED'],
    [{ invalidAgent: true }, 'AGENT_NOT_ALLOWED_IN_PROJECT'],
    [{ archivedProject: true }, 'PROJECT_ARCHIVED'],
    [{ task: { archivedAt: 1 } }, 'TASK_ARCHIVED'],
    [{ missing: true }, 'TASK_NOT_FOUND'],
    [{ task: { projectId: 'foreign' } }, 'TASK_NOT_FOUND'],
    [{ task: { priority: 'p3' } }, 'TASK_METADATA_STALE'],
    [
      { task: { assigneeType: 'user', assigneeId: 'new-owner' } },
      'TASK_METADATA_STALE',
    ],
  ] as const)(
    'refuses combined changes before either field changes (%j)',
    async (options, code) => {
      const f = fixture(options);
      const before = { ...f.task };
      await expect(f.call(combined)).rejects.toMatchObject({ code });
      expect(f.task).toEqual(before);
      expect(activity(f.statements)).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();
    },
  );

  it('stale desired no-op still refuses: desired equality does not replace the expectation', async () => {
    const f = fixture({ task: { priority: 'p1' } });
    await expect(
      f.call({ taskId: 'task', priority: 'p1', expected: { priority: null } }),
    ).rejects.toMatchObject({ code: 'TASK_METADATA_STALE' });
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it.each([{ missing: true }, { task: { projectId: 'foreign' } }])(
    'never locks a missing or foreign-project target (%j)',
    async (options) => {
      const f = fixture(options);
      await expect(f.call(combined)).rejects.toMatchObject({
        code: 'TASK_NOT_FOUND',
        status: 404,
      });
      expect(
        f.statements.some(
          ({ text }) => text.startsWith('UPDATE') || text.startsWith('INSERT'),
        ),
      ).toBe(false);
    },
  );

  it('assigning the running issuer to its live target is still a transfer refusal', async () => {
    const f = fixture({ live: 'agent' });
    await expect(
      f.call({
        taskId: 'task',
        agentId: 'manager',
        expected: { assignee: null },
      }),
    ).rejects.toMatchObject({ code: 'TASK_HAS_LIVE_RUN' });
  });
});

describe('an agent links a task to the tasks it waits for [TASK-R110]', () => {
  const first = { id: 'first' };
  const second = { id: 'second' };
  interface Blockers {
    add?: readonly string[];
    remove?: readonly string[];
  }
  const link = (blockedBy: Blockers) => ({ taskId: 'task', blockedBy });

  it('names the agent on the link, its timeline line and its audit entry, and answers the blockers', async () => {
    const f = fixture({ others: [first, second] });
    expect(await f.call(link({ add: ['first', 'second', 'first'] }))).toEqual({
      taskId: 'task',
      priority: null,
      assigneeType: null,
      assigneeId: null,
      blockedBy: [
        { taskId: 'first', title: 'Title of first', status: 'todo' },
        { taskId: 'second', title: 'Title of second', status: 'todo' },
      ],
      changed: true,
    });
    const inserts = f.statements.filter(({ text }) =>
      text.startsWith('INSERT INTO app.task_dependencies'),
    );
    expect(inserts.map(({ values }) => values.slice(0, 6))).toEqual([
      ['org', 'project', 'first', 'task', 'manager', 'agent'],
      ['org', 'project', 'second', 'task', 'manager', 'agent'],
    ]);
    expect(activity(f.statements).map((row) => row.values.slice(3, 8))).toEqual(
      [
        ['agent', 'manager', 'dependency.added', null, 'first'],
        ['agent', 'manager', 'dependency.added', null, 'second'],
      ],
    );
    expect(vi.mocked(createAuditLog).mock.calls.map((call) => call[1])).toEqual(
      ['first', 'second'].map((blockerTaskId) =>
        expect.objectContaining({
          action: 'task.dependency.added',
          actorType: 'api',
          actorId: 'manager',
          resourceId: 'task',
          metadata: { viaAgent: true, projectId: 'project', blockerTaskId },
        }),
      ),
    );
    expect(emitHintInTx).toHaveBeenCalledTimes(2);
    // The task is locked before its links are read, and nothing else of it
    // changes.
    const at = (start: string) =>
      f.statements.findIndex(({ text }) => text.includes(start));
    expect(at('SET updated_at_ms = updated_at_ms')).toBeLessThan(
      at('FROM app.task_dependencies'),
    );
    expect(f.task).toEqual(taskRow());
  });

  it('takes a link off, an archived blocker’s included, and names the one that is left', async () => {
    const f = fixture({
      others: [{ ...first, archived: true }, second],
      links: [
        ['first', 'task'],
        ['second', 'task'],
      ],
    });
    expect(await f.call(link({ remove: ['first'] }))).toMatchObject({
      blockedBy: [{ taskId: 'second' }],
      changed: true,
    });
    expect(activity(f.statements).map((row) => row.values.slice(3, 8))).toEqual(
      [['agent', 'manager', 'dependency.removed', 'first', null]],
    );
    expect(vi.mocked(createAuditLog).mock.calls[0]?.[1]).toMatchObject({
      action: 'task.dependency.removed',
      actorId: 'manager',
      metadata: { viaAgent: true, blockerTaskId: 'first' },
    });
  });

  it.each([
    ['adding a link that is there', { add: ['first'] }],
    ['adding one whose blocker was archived since', { add: ['retired'] }],
    ['removing one that is not', { remove: ['second'] }],
    ['removing one no task has', { remove: ['nowhere'] }],
  ])(
    'changes nothing and refuses nothing: %s, even on a closed task',
    async (_case, blockedBy) => {
      const f = fixture({
        task: { status: 'done' },
        others: [first, second, { id: 'retired', archived: true }],
        links: [
          ['first', 'task'],
          ['retired', 'task'],
        ],
      });
      expect(await f.call(link(blockedBy))).toMatchObject({
        blockedBy: [{ taskId: 'first' }, { taskId: 'retired', archived: true }],
        changed: false,
      });
      expect(activity(f.statements)).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();
      expect(emitHintInTx).not.toHaveBeenCalled();
    },
  );

  it.each(['backlog', 'todo', 'in_progress'] as const)(
    'links a task in %s, also while a run works it',
    async (status) => {
      for (const live of ['agent', 'automation'] as const) {
        const f = fixture({ task: { status }, others: [first], live });
        expect(await f.call(link({ add: ['first'] }))).toMatchObject({
          changed: true,
        });
        expect(f.links).toEqual([['first', 'task']]);
      }
    },
  );

  const refusals: readonly (readonly [
    string,
    NonNullable<Parameters<typeof fixture>[0]>,
    Blockers,
    string,
    RegExp,
  ])[] = [
    [
      'a link to itself',
      {},
      { add: ['task'] },
      'TASK_DEPENDENCY_SELF',
      /cannot wait for itself/,
    ],
    [
      'a link to a task of another project, or to none at all',
      { others: [first] },
      { add: ['first', 'elsewhere'] },
      'TASK_DEPENDENCY_PROJECT_MISMATCH',
      /stays within one project.*blockedBy\.add\[1\].*write a comment/,
    ],
    [
      'a link to an archived task',
      { others: [first, { id: 'retired', archived: true }] },
      { add: ['first', 'retired'] },
      'TASK_ARCHIVED',
      /blockedBy\.add\[1\] is archived/,
    ],
    [
      'a link to a task that waits for it',
      { others: [first], links: [['task', 'first']] },
      { add: ['first'] },
      'TASK_DEPENDENCY_CYCLE',
      /blockedBy\.add\[0\] waits for this task.*neither could ever start/,
    ],
    [
      'a link to a task that waits for it through another',
      {
        others: [first, second],
        links: [
          ['task', 'first'],
          ['first', 'second'],
        ],
      },
      { add: ['second'] },
      'TASK_DEPENDENCY_CYCLE',
      /blockedBy\.add\[0\] waits for this task/,
    ],
    [
      'a link to a managed review context',
      { others: [{ ...first, reviewContext: true }] },
      { add: ['first'] },
      'TASK_DEPENDENCY_REVIEW_CONTEXT',
      /managed review context neither waits/,
    ],
    ...(['in_review', 'done', 'cancelled'] as const).map(
      (status) =>
        [
          `a new blocker in ${status}`,
          { task: { status }, others: [first] },
          { add: ['first'] },
          'TASK_METADATA_BLOCKERS_PROTECTED',
          new RegExp(`this one is ${status}`),
        ] as const,
    ),
    [
      'taking a blocker off in in_review',
      { task: { status: 'in_review' }, links: [['first', 'task']] },
      { remove: ['first'] },
      'TASK_METADATA_BLOCKERS_PROTECTED',
      /this one is in_review/,
    ],
  ];
  it.each(refusals)(
    'refuses %s, says what to do, and writes nothing of the request',
    async (_case, options, blockedBy, code, message) => {
      const f = fixture(options);
      const before = { ...f.task };
      await expect(
        f.call({
          ...combined,
          blockedBy: { add: [], remove: [], ...blockedBy },
        }),
      ).rejects.toMatchObject({
        code,
        message: expect.stringMatching(message),
      });
      expect(f.task).toEqual(before);
      expect(f.links).toEqual(options.links ?? []);
      expect(activity(f.statements)).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();
      // What an agent reads of a refusal is cut at 400 characters.
      const refusal = await f.call(link(blockedBy)).then(
        () => '',
        (error: unknown) => (error instanceof Error ? error.message : ''),
      );
      expect(refusal).not.toBe('');
      expect(refusal.length).toBeLessThan(400);
    },
  );

  it('reads no link for a request that names none', async () => {
    const f = fixture();
    await f.call({ ...combined, blockedBy: { add: [], remove: [] } });
    expect(
      f.statements.filter(({ text }) =>
        text.includes('FROM app.task_dependencies'),
      ),
    ).toHaveLength(1);
  });

  it('links tasks of a board its project’s dispatch serves, and never one of a board it does not', async () => {
    const served = fixture({
      task: { projectId: 'served-board' },
      others: [first],
    });
    await served.call(link({ add: ['first'] }), ['served-board']);
    expect(served.links).toEqual([['first', 'task']]);
    const unserved = fixture({
      task: { projectId: 'other-board' },
      others: [first],
    });
    await expect(
      unserved.call(link({ add: ['first'] }), ['served-board']),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(unserved.links).toEqual([]);
  });
});

describe('the agents of a dispatch work the boards it serves like their own [TASK-R73]', () => {
  it('changes a task of a board its project’s dispatch serves, and never one of a board it does not', async () => {
    const served = fixture({ task: { projectId: 'served-board' } });
    expect(
      await served.call(
        {
          taskId: 'task',
          priority: 'p1',
          expected: { priority: null },
        },
        ['served-board'],
      ),
    ).toMatchObject({ taskId: 'task', priority: 'p1', changed: true });
    const unserved = fixture({ task: { projectId: 'other-board' } });
    await expect(
      unserved.call(
        {
          taskId: 'task',
          priority: 'p1',
          expected: { priority: null },
        },
        ['served-board'],
      ),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  });
});
