/**
 * The task reads a manager agent walks a whole queue with (#3955): `task_find`
 * pages through every matching task with an opaque cursor bound to its
 * listing, and `task_get` answers ids for everything it lists, pages the
 * discussion and the run history, and tells running, finished and
 * person-bound work apart. A cursor the listing did not answer, and a read
 * that failed, are answered as such — never as a first page or an idle task.
 *
 * The board here is in memory: the keyset the domain runs in SQL (whose
 * order Postgres proves in `domains/tasks/agent-read-tools.integration.ts`)
 * is replayed over it, so these tests lock what the door does with a page —
 * its size, its end, its cursor — not the database's order.
 */

import type { PendingReviewIdentity } from '@tale/shared/schemas/task-review';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '../../../../lib/shared/errors/app-error';
import { functionRefName } from '../../../../lib/shared/handlers/function-refs';
import { mintCursorFor } from '../../lib/signed_cursor';
import { taskFindListing } from './workspace_domain_tools';
import { dispatchWorkspaceToolImpl } from './workspace_tools_bridge';

vi.mock('../../lib/helpers/org_slug', () => ({
  orgSlugFromId: () => Promise.resolve('acme'),
}));

interface BoardTask {
  _id: string;
  number: number;
  title: string;
  status: string;
  rank: string;
  projectId: string;
  commentCount: number;
  createdAt: number;
  updatedAt: number;
  pendingReview?: PendingReviewIdentity | null;
  labels?: string[];
}

type Scope =
  | { kind: 'project'; projectId: string }
  | { kind: 'org'; allowedProjectIds?: string[] };

/** `n` tasks of one column, tied on status, rank and creation millisecond —
 * only their ids tell them apart. */
function tiedBoard(n: number, projectId = 'p-1'): BoardTask[] {
  return Array.from({ length: n }, (_, index) => ({
    _id: `t-${String(index).padStart(4, '0')}`,
    number: index + 1,
    title: `Task ${index + 1}`,
    status: 'backlog',
    rank: '0|hzzzzz:',
    projectId,
    commentCount: 0,
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
  }));
}

const compare = (a: readonly (string | number)[], b: typeof a): number => {
  for (let index = 0; index < a.length; index++) {
    const left = a[index] ?? '';
    const right = b[index] ?? '';
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
};

/** The domain's keyset, replayed in memory: rows strictly after `after` in
 * `order`, filtered like the SQL filters them. */
function keysetPage(
  board: readonly BoardTask[],
  args: Record<string, unknown>,
) {
  const key = (task: BoardTask) =>
    args.order === 'created'
      ? [task.createdAt, task._id]
      : [task.status, task.rank, task._id];
  const after = args.after as Record<string, unknown> | undefined;
  const afterKey =
    after === undefined
      ? undefined
      : after.order === 'created'
        ? [after.createdAt as number, after.id as string]
        : [after.status as string, after.rank as string, after.id as string];
  const projectIds =
    typeof args.projectId === 'string'
      ? [args.projectId]
      : (args.projectIds as string[] | undefined);
  return board
    .filter(
      (task) =>
        (projectIds === undefined || projectIds.includes(task.projectId)) &&
        (args.status === undefined || task.status === args.status) &&
        (args.reviewerAgentId === undefined ||
          (task.pendingReview?.reviewer?.kind === 'agent' &&
            task.pendingReview.reviewer.agentId === args.reviewerAgentId)),
    )
    .sort((a, b) => compare(key(a), key(b)))
    .filter(
      (task) => afterKey === undefined || compare(key(task), afterKey) > 0,
    )
    .slice(0, args.limit as number);
}

interface Harness {
  board: BoardTask[];
  scope: Scope;
  context: (args: Record<string, unknown>) => unknown;
  workState: (args: Record<string, unknown>) => unknown;
  occupancy: (args: Record<string, unknown>) => unknown;
  reviewFiles?: (args: Record<string, unknown>) => unknown;
}

function createHarness(overrides: Partial<Harness> = {}) {
  const harness: Harness = {
    board: tiedBoard(3),
    scope: { kind: 'project', projectId: 'p-1' },
    context: () => ({
      task: {
        _id: 't-0000',
        title: 'Task 1',
        status: 'todo',
        projectId: 'p-1',
      },
      project: { name: 'Fleet' },
      subtasks: [],
      blockedBy: [],
      comments: [],
      commentsHasMore: false,
    }),
    workState: () => ({
      agentRuns: [],
      agentRunsHasMore: false,
      workflowRun: null,
      pendingReview: null,
    }),
    occupancy: () => ({ currentRun: null, workflowRun: null }),
    ...overrides,
  };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const runQuery = vi.fn(
    async (ref: unknown, args: Record<string, unknown>): Promise<unknown> => {
      const name = functionRefName(ref);
      calls.push({ name, args });
      if (name === 'sandbox/workspace_access:resolveSessionActionContext') {
        return { allowed: true, actorId: 'agent-1', scope: harness.scope };
      }
      if (name === 'tasks/internal_queries:listTasksForAgent') {
        return keysetPage(harness.board, args);
      }
      if (name === 'projects/internal_queries:getProjectLabelsForOrg') {
        return [];
      }
      if (name === 'tasks/internal_queries:getTaskByIdInternal') {
        const id = String(args.taskId);
        if (id === 't-foreign') return { _id: id, projectId: 'p-other' };
        return id.startsWith('t-')
          ? { _id: id, projectId: 'p-1', status: 'todo' }
          : null;
      }
      if (name === 'tasks/internal_queries:getTaskContextForAgent') {
        return harness.context(args);
      }
      if (name === 'tasks/internal_queries:getTaskOccupancyForAgent') {
        return harness.occupancy(args);
      }
      if (name === 'tasks/internal_queries:getTaskWorkStateForAgent') {
        return harness.workState(args);
      }
      if (name === 'tasks/internal_queries:getTaskReviewFilesForAgent') {
        return harness.reviewFiles?.(args) ?? null;
      }
      return null;
    },
  );
  const ctx = {
    runQuery,
    runMutation: vi.fn(() => Promise.resolve(null)),
    runAction: vi.fn(),
  };
  /** `taskRun: false`: an automation's agent step, whose token names none. */
  const call = (
    tool: string,
    callArgs: Record<string, unknown>,
    { taskRun = true }: { taskRun?: boolean } = {},
  ) =>
    dispatchWorkspaceToolImpl(ctx as never, {
      organizationId: 'org-1',
      sessionId: 'pa-agent-1',
      ...(taskRun ? { taskRunExecId: 'exec-1' } : {}),
      tool,
      callArgs,
    }) as Promise<Record<string, unknown>>;
  const called = (name: string) =>
    calls.filter((entry) => entry.name === `tasks/internal_queries:${name}`);
  return { harness, call, called, calls };
}

const outputOf = (result: Record<string, unknown>) =>
  result.output as Record<string, unknown>;
const tasksOf = (result: Record<string, unknown>) =>
  (outputOf(result).tasks as { taskId: string }[]).map((task) => task.taskId);

/** Walk a listing to its end, as a manager would. */
async function walk(
  call: ReturnType<typeof createHarness>['call'],
  args: Record<string, unknown>,
) {
  const pages: Record<string, unknown>[] = [];
  let cursor: unknown;
  for (let guard = 0; guard < 50; guard++) {
    const result = await call('task_find', {
      ...args,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    expect(result.status).toBe('ok');
    pages.push(outputOf(result));
    if (outputOf(result).isDone === true) break;
    cursor = outputOf(result).continueCursor;
  }
  return pages;
}

describe('task_find pages a whole queue', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns captured identities across every review page, including deleted reviewers', async () => {
    const board = tiedBoard(63).map((task, index) =>
      Object.assign(task, {
        status: 'in_review',
        pendingReview: {
          approvalId: `approval-${index}`,
          runId: `source-${index}`,
          reviewer: {
            kind: 'agent' as const,
            agentId: index === 62 ? 'deleted-agent' : 'agent-1',
          },
        },
      }),
    );
    const { call, called } = createHarness({ board });
    const all = await walk(call, { status: 'in_review', limit: 20 });
    expect(
      all.flatMap((page) =>
        (page.tasks as { pendingReview: unknown }[]).map(
          (task) => task.pendingReview,
        ),
      ),
    ).toEqual(board.map((task) => task.pendingReview));
    const own = await walk(call, { reviewerAgentId: 'agent-1', limit: 20 });
    expect(
      own.flatMap((page) =>
        (page.tasks as { taskId: string }[]).map((task) => task.taskId),
      ),
    ).toEqual(board.slice(0, 62).map((task) => task._id));
    expect(called('listTasksForAgent').at(-1)?.args.reviewerAgentId).toBe(
      'agent-1',
    );
  });

  it('preserves human and null captured summaries without inventing an agent', async () => {
    const board = tiedBoard(2);
    board[0]!.pendingReview = {
      approvalId: 'human-approval',
      runId: null,
      reviewer: { kind: 'user', userId: 'person-1' },
    };
    board[1]!.pendingReview = null;
    const { call } = createHarness({ board });
    expect(
      (
        outputOf(await call('task_find', {})).tasks as {
          pendingReview: unknown;
        }[]
      ).map((task) => task.pendingReview),
    ).toEqual(board.map((task) => task.pendingReview));
  });

  it.each([null, 3, {}, '', '   ', 'a'.repeat(201)])(
    'refuses malformed reviewerAgentId %j before the task read',
    async (reviewerAgentId) => {
      const { call, called } = createHarness();
      const result = await call('task_find', { reviewerAgentId });
      expect(result.status).toBe('invalid_args');
      expect(String(result.message)).toContain('reviewerAgentId');
      expect(called('listTasksForAgent')).toHaveLength(0);
    },
  );

  it.each(['board', 'created'] as const)(
    'walks 251 tasks tied on status, rank and creation time exactly once (%s order)',
    async (order) => {
      const { harness, call, called } = createHarness({
        board: tiedBoard(251),
      });
      const pages = await walk(call, { status: 'backlog', order, limit: 50 });
      expect(pages.map((page) => (page.tasks as unknown[]).length)).toEqual([
        50, 50, 50, 50, 50, 1,
      ]);
      const seen = pages.flatMap((page) =>
        (page.tasks as { taskId: string }[]).map((task) => task.taskId),
      );
      expect(new Set(seen).size).toBe(251);
      expect(seen).toEqual(harness.board.map((task) => task._id));
      // Every page but the last says more follows, and hands the cursor on;
      // the last says it is the end and hands none back.
      for (const page of pages.slice(0, -1)) {
        expect(page.isDone).toBe(false);
        expect(typeof page.continueCursor).toBe('string');
        expect(page).not.toHaveProperty('totalFound');
      }
      const last = pages.at(-1);
      expect(last?.isDone).toBe(true);
      expect(last).not.toHaveProperty('continueCursor');
      // A later page's count is that page's, never the listing's total.
      expect(last).not.toHaveProperty('totalFound');
      // One row past each page, and the order the walk asked for.
      expect(
        called('listTasksForAgent').map((entry) => entry.args.limit),
      ).toEqual([51, 51, 51, 51, 51, 51]);
      for (const entry of called('listTasksForAgent')) {
        expect(entry.args.order).toBe(order);
      }
    },
  );

  it('resumes after the row the previous page ended on, inside a tie', async () => {
    const { call, called } = createHarness({ board: tiedBoard(5) });
    const first = await call('task_find', { limit: 2 });
    await call('task_find', {
      limit: 2,
      cursor: outputOf(first).continueCursor,
    });
    expect(called('listTasksForAgent')[1]?.args.after).toEqual({
      order: 'board',
      status: 'backlog',
      rank: '0|hzzzzz:',
      id: 't-0001',
    });
    const created = await call('task_find', { order: 'created', limit: 2 });
    await call('task_find', {
      order: 'created',
      limit: 2,
      cursor: outputOf(created).continueCursor,
    });
    expect(called('listTasksForAgent')[3]?.args.after).toEqual({
      order: 'created',
      createdAt: 1_790_000_000_000,
      id: 't-0001',
    });
  });

  it('says on each row how many unfinished tasks it waits for, and nothing where the platform did not count them [TASK-R110]', async () => {
    const [waits, free, uncounted] = tiedBoard(3);
    const { call } = createHarness({
      board: [
        Object.assign({}, waits, { openBlockers: 2 }),
        Object.assign({}, free, { openBlockers: 0 }),
        uncounted,
      ].filter((task) => task !== undefined),
    });
    const rows = outputOf(await call('task_find', {})).tasks as Record<
      string,
      unknown
    >[];
    expect(rows.map((row) => row.openBlockers)).toEqual([2, 0, undefined]);
    expect(rows[2]).not.toHaveProperty('openBlockers');
  });

  it('names a total only when one page holds every matching task', async () => {
    const { call } = createHarness({ board: tiedBoard(3) });
    const result = await call('task_find', {});
    expect(outputOf(result)).toMatchObject({ isDone: true, totalFound: 3 });
    expect(outputOf(result)).not.toHaveProperty('continueCursor');
    expect(outputOf(result)).not.toHaveProperty('note');
    const paged = await call('task_find', { limit: 2 });
    expect(outputOf(paged)).not.toHaveProperty('totalFound');
    expect(String(outputOf(paged).note)).toContain('continueCursor');
  });

  it('reads the first page for no cursor, null or an empty one', async () => {
    const { call, called } = createHarness({ board: tiedBoard(3) });
    for (const cursor of [undefined, null, '']) {
      const result = await call(
        'task_find',
        cursor !== undefined ? { cursor } : {},
      );
      expect(tasksOf(result)).toEqual(['t-0000', 't-0001', 't-0002']);
    }
    for (const entry of called('listTasksForAgent')) {
      expect(entry.args).not.toHaveProperty('after');
    }
  });

  it('continues only the listing that answered the cursor', async () => {
    const { call, called } = createHarness({ board: tiedBoard(5) });
    const first = await call('task_find', { status: 'backlog', limit: 2 });
    const cursor = outputOf(first).continueCursor;
    const reads = called('listTasksForAgent').length;
    for (const changed of [
      { status: 'todo' },
      {},
      { status: 'backlog', order: 'created' },
      { status: 'backlog', includeArchived: true },
      { status: 'backlog', assigneeId: 'agent-2' },
      { status: 'backlog', reviewerAgentId: 'agent-2' },
    ]) {
      const result = await call('task_find', { ...changed, limit: 2, cursor });
      expect(result.status).toBe('invalid_args');
      expect(String(result.message)).toContain('"cursor"');
    }
    // The page size may change between pages.
    const resized = await call('task_find', {
      status: 'backlog',
      limit: 3,
      cursor,
    });
    expect(tasksOf(resized)).toEqual(['t-0002', 't-0003', 't-0004']);
    // A refused cursor read nothing.
    expect(called('listTasksForAgent')).toHaveLength(reads + 1);
  });

  it('refuses a cursor from another scope — another project, another bound set, the organization', async () => {
    const { harness, call } = createHarness({ board: tiedBoard(5) });
    const first = await call('task_find', { limit: 2 });
    const cursor = outputOf(first).continueCursor;
    for (const scope of [
      { kind: 'project', projectId: 'p-2' },
      { kind: 'org' },
      { kind: 'org', allowedProjectIds: ['p-1', 'p-2'] },
    ] as Scope[]) {
      harness.scope = scope;
      const result = await call('task_find', { limit: 2, cursor });
      expect(result.status).toBe('invalid_args');
    }
    // A bound set is one scope whatever order the resolver lists it in.
    harness.scope = { kind: 'org', allowedProjectIds: ['p-2', 'p-1'] };
    const bound = await call('task_find', { limit: 2 });
    harness.scope = { kind: 'org', allowedProjectIds: ['p-1', 'p-2'] };
    const reordered = await call('task_find', {
      limit: 2,
      cursor: outputOf(bound).continueCursor,
    });
    expect(reordered.status).toBe('ok');
    harness.scope = { kind: 'org', allowedProjectIds: ['p-1', 'p-3'] };
    const rebound = await call('task_find', {
      limit: 2,
      cursor: outputOf(bound).continueCursor,
    });
    expect(rebound.status).toBe('invalid_args');
  });

  it('refuses a malformed, edited or foreign cursor instead of restarting at page one', async () => {
    const { call, called } = createHarness({ board: tiedBoard(5) });
    const first = await call('task_find', { limit: 2 });
    const cursor = String(outputOf(first).continueCursor);
    const dot = cursor.lastIndexOf('.');
    const position = cursor.slice(0, dot);
    const tag = cursor.slice(dot + 1);
    const flipped = `${position.slice(0, -1)}${position.endsWith('A') ? 'B' : 'A'}`;
    const boardListing = taskFindListing({
      order: 'board',
      target: { projectId: 'p-1' },
      includeArchived: false,
    });
    // The listing's own name signs the cursor it answered.
    expect(mintCursorFor('org-1', boardListing, position)).toBe(cursor);
    const reads = called('listTasksForAgent').length;
    for (const bad of [
      'not-a-cursor',
      cursor.slice(0, -1),
      `${flipped}.${tag}`,
      position,
      '   ',
      42,
      { cursor },
      // Another organization's cursor for the same listing, a REST list's
      // cursor, and one of task_get's lists: signed, but not by this one.
      mintCursorFor('org-2', boardListing, position),
      mintCursorFor('org-1', 'task-comments:t-0000', '12'),
      mintCursorFor('org-1', 'agent:task_get:comments:t-0000', '12'),
    ]) {
      const result = await call('task_find', { limit: 2, cursor: bad });
      expect(result).toEqual({
        status: 'invalid_args',
        message: expect.stringContaining('"cursor" is not a cursor'),
      });
    }
    expect(called('listTasksForAgent')).toHaveLength(reads);
  });

  it('refuses a position of another order even when this listing signed it', async () => {
    const { call, called } = createHarness({ board: tiedBoard(5) });
    const first = await call('task_find', { limit: 2 });
    const cursor = String(outputOf(first).continueCursor);
    const created = Buffer.from(
      JSON.stringify(['created', 1_790_000_000_000, 't-0001']),
    ).toString('base64url');
    // Re-sign the other order's position under the board listing's name.
    const forged = mintCursorFor(
      'org-1',
      taskFindListing({
        order: 'board',
        target: { projectId: 'p-1' },
        includeArchived: false,
      }),
      created,
    );
    expect(forged).not.toBe(cursor);
    const reads = called('listTasksForAgent').length;
    const result = await call('task_find', { limit: 2, cursor: forged });
    expect(result.status).toBe('invalid_args');
    expect(called('listTasksForAgent')).toHaveLength(reads);
  });

  it('reads at least one task a page, so a fractional limit never answers an empty end', async () => {
    const { call, called } = createHarness({ board: tiedBoard(3) });
    const result = await call('task_find', { limit: 0.5 });
    expect(tasksOf(result)).toEqual(['t-0000']);
    expect(outputOf(result)).toMatchObject({ isDone: false });
    expect(called('listTasksForAgent')[0]?.args.limit).toBe(2);
  });

  it('refuses an order it does not walk', async () => {
    const { call } = createHarness();
    const result = await call('task_find', { order: 'priority' });
    expect(result).toEqual({
      status: 'invalid_args',
      message: '"order" must be one of board, created.',
    });
  });

  it('answers a failed read as an error, never as an empty queue', async () => {
    const { harness, call } = createHarness();
    harness.board = null as unknown as BoardTask[];
    const result = await call('task_find', {});
    expect(result.status).toBe('error');
    expect(result).not.toHaveProperty('output');
  });
});

describe('task_get reads what a manager decides with', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    'reviewer_unavailable',
    'permission_missing',
    'source_required',
    'source_changed',
    'self_review',
    'human_policy',
    'policy_unavailable',
    null,
  ])(
    'relays the shared captured-agent blocker %s to the native caller',
    async (agentReviewBlockedReason) => {
      const { call } = createHarness({
        workState: () => ({
          agentRuns: [],
          agentRunsHasMore: false,
          workflowRun: null,
          pendingReview: {
            approvalId: 'a-1',
            round: 1,
            runId: 'r-1',
            reviewer: { kind: 'agent', agentId: 'reviewer-1' },
            requestedFor: null,
            implementationAgentId: 'worker',
            evidenceRevision: 'a'.repeat(64),
            createdAt: 1_790_000_000_000,
            agentReviewBlockedReason,
          },
        }),
      });
      const result = await call('task_get', { taskId: 't-0000' });
      expect(outputOf(result).pendingReview).toMatchObject({
        agentReviewBlockedReason,
      });
    },
  );

  const run = (overrides: Record<string, unknown> = {}) => ({
    id: 'run-2',
    seq: 12,
    agentId: 'agent-impl',
    status: 'settled',
    trigger: 'manual',
    startedAt: 1_790_000_000_000,
    launchedAt: 1_790_000_001_000,
    settledAt: 1_790_000_600_000,
    waitingForCapacity: false,
    failureCode: null,
    feedback: null,
    feedbackTruncated: false,
    ...overrides,
  });

  it('answers ids for subtasks, both ends of its links and comments, and ISO dates', async () => {
    const { call } = createHarness({
      context: () => ({
        task: { _id: 't-0000', title: 'Ship it', status: 'in_review' },
        project: { name: 'Fleet', key: 'FL' },
        subtasks: [
          { taskId: 't-0001', number: 2, title: 'Sub', status: 'todo' },
        ],
        blockedBy: [
          { taskId: 't-0002', number: 3, title: 'Blocker', status: 'done' },
        ],
        blocks: [
          { taskId: 't-0003', number: 4, title: 'Waits', status: 'backlog' },
        ],
        blocksTruncated: true,
        comments: [
          {
            commentId: 'm-1',
            authorType: 'agent',
            authorId: 'agent-impl',
            body: 'Question for the manager (key q-1): which queue?',
            createdAt: 1_790_000_500_000,
            editedAt: 1_790_000_550_000,
          },
        ],
        commentsHasMore: false,
      }),
    });
    const result = await call('task_get', { taskId: 't-0000' });
    expect(result.status).toBe('ok');
    const output = outputOf(result);
    expect(output.subtasks).toEqual([
      { taskId: 't-0001', number: 2, title: 'Sub', status: 'todo' },
    ]);
    expect(output.blockedBy).toEqual([
      { taskId: 't-0002', number: 3, title: 'Blocker', status: 'done' },
    ]);
    expect(output.blocks).toEqual([
      { taskId: 't-0003', number: 4, title: 'Waits', status: 'backlog' },
    ]);
    expect(output.blocksTruncated).toBe(true);
    expect(output).not.toHaveProperty('blockedByTruncated');
    expect(output.comments).toEqual([
      {
        commentId: 'm-1',
        authorType: 'agent',
        authorId: 'agent-impl',
        body: 'Question for the manager (key q-1): which queue?',
        createdAt: '2026-09-21T14:21:40.000Z',
        editedAt: '2026-09-21T14:22:30.000Z',
      },
    ]);
    expect(output.commentsPage).toEqual({ isDone: true });
    expect(output.agentRunsPage).toEqual({ isDone: true });
    expect(output.workflowRun).toBeNull();
    expect(output.pendingReview).toBeNull();
  });

  it('pages the discussion past its newest window, bound to the task', async () => {
    const { harness, call, called } = createHarness();
    harness.context = (args) => ({
      task: { _id: args.taskId, title: 'Busy', status: 'todo' },
      project: null,
      subtasks: [],
      blockedBy: [],
      comments: [],
      commentsHasMore: args.commentsBefore === undefined,
      ...(args.commentsBefore === undefined ? { commentsNextBefore: 41 } : {}),
    });
    const newest = await call('task_get', {
      taskId: 't-0000',
      commentLimit: 50,
    });
    const page = outputOf(newest).commentsPage as Record<string, unknown>;
    expect(page.isDone).toBe(false);
    const older = await call('task_get', {
      taskId: 't-0000',
      commentLimit: 50,
      commentCursor: page.continueCursor,
    });
    expect(outputOf(older).commentsPage).toEqual({ isDone: true });
    expect(
      called('getTaskContextForAgent').map(
        (entry) => entry.args.commentsBefore,
      ),
    ).toEqual([undefined, 41]);
    expect(called('getTaskContextForAgent')[0]?.args.commentLimit).toBe(50);
    // Another task's cursor, the run list's, and garbage are refused before
    // the task's context is read.
    const reads = called('getTaskContextForAgent').length;
    for (const [taskId, commentCursor] of [
      ['t-0001', page.continueCursor],
      [
        't-0000',
        mintCursorFor('org-1', 'agent:task_get:agent_runs:t-0000', '41'),
      ],
      ['t-0000', 'garbage'],
      ['t-0000', 41],
    ] as const) {
      const result = await call('task_get', { taskId, commentCursor });
      expect(result).toEqual({
        status: 'invalid_args',
        message: expect.stringContaining('"commentCursor" is not a cursor'),
      });
    }
    expect(called('getTaskContextForAgent')).toHaveLength(reads);
  });

  it('pages the run history newest first with runCursor', async () => {
    const { harness, call, called } = createHarness();
    harness.workState = (args) =>
      args.runsBeforeSeq === undefined
        ? {
            agentRuns: [
              run({ id: 'run-3', seq: 13 }),
              run({ id: 'run-2', seq: 12 }),
            ],
            agentRunsHasMore: true,
            workflowRun: null,
            pendingReview: null,
          }
        : {
            agentRuns: [run({ id: 'run-1', seq: 11 })],
            agentRunsHasMore: false,
            workflowRun: null,
            pendingReview: null,
          };
    const newest = await call('task_get', { taskId: 't-0000', runLimit: 2 });
    const runs = outputOf(newest).agentRuns as { runId: string }[];
    expect(runs.map((entry) => entry.runId)).toEqual(['run-3', 'run-2']);
    const page = outputOf(newest).agentRunsPage as Record<string, unknown>;
    expect(page.isDone).toBe(false);
    const older = await call('task_get', {
      taskId: 't-0000',
      runLimit: 2,
      runCursor: page.continueCursor,
    });
    expect(
      (outputOf(older).agentRuns as { runId: string }[]).map(
        (entry) => entry.runId,
      ),
    ).toEqual(['run-1']);
    expect(outputOf(older).agentRunsPage).toEqual({ isDone: true });
    expect(
      called('getTaskWorkStateForAgent').map(
        (entry) => entry.args.runsBeforeSeq,
      ),
    ).toEqual([undefined, 12]);
    const refused = await call('task_get', {
      taskId: 't-0000',
      runCursor: mintCursorFor('org-1', 'agent:task_get:comments:t-0000', '12'),
    });
    expect(refused.status).toBe('invalid_args');
  });

  it('clamps runLimit and defaults it to five', async () => {
    const { call, called } = createHarness();
    await call('task_get', { taskId: 't-0000' });
    await call('task_get', { taskId: 't-0000', runLimit: 500 });
    await call('task_get', { taskId: 't-0000', runLimit: -3 });
    // A fraction below one reads one run, never an empty page that says
    // more follow with no position to continue from.
    await call('task_get', { taskId: 't-0000', runLimit: 0.5 });
    expect(
      called('getTaskWorkStateForAgent').map((entry) => entry.args.runLimit),
    ).toEqual([5, 20, 5, 1]);
    // The run state is read for the task's own project.
    expect(called('getTaskWorkStateForAgent')[0]?.args.projectId).toBe('p-1');
  });

  it('tells running, finished and person-bound work apart', async () => {
    const { harness, call } = createHarness();
    const read = async (state: Record<string, unknown>) => {
      harness.workState = () => ({
        agentRuns: [],
        agentRunsHasMore: false,
        workflowRun: null,
        pendingReview: null,
        ...state,
      });
      const result = await call('task_get', { taskId: 't-0000' });
      expect(result.status).toBe('ok');
      return outputOf(result);
    };

    const running = await read({
      agentRuns: [
        run({
          status: 'running',
          settledAt: null,
          feedback: 'Answer a-9 to q-1',
        }),
      ],
    });
    expect((running.agentRuns as Record<string, unknown>[])[0]).toEqual({
      runId: 'run-2',
      agentId: 'agent-impl',
      status: 'running',
      live: true,
      trigger: 'manual',
      startedAt: '2026-09-21T14:13:20.000Z',
      launchedAt: '2026-09-21T14:13:21.000Z',
      feedback: 'Answer a-9 to q-1',
    });

    const queued = await read({
      agentRuns: [
        run({
          status: 'queued',
          launchedAt: null,
          settledAt: null,
          waitingForCapacity: true,
        }),
      ],
    });
    expect((queued.agentRuns as Record<string, unknown>[])[0]).toMatchObject({
      live: true,
      waitingForCapacity: true,
    });

    for (const status of ['settled', 'failed', 'cancelled']) {
      const finished = await read({
        agentRuns: [
          run({
            status,
            failureCode: status === 'failed' ? 'harness_error' : null,
            feedback: 'x'.repeat(500),
            feedbackTruncated: true,
          }),
        ],
      });
      const view = (finished.agentRuns as Record<string, unknown>[])[0];
      expect(view).toMatchObject({
        status,
        live: false,
        settledAt: '2026-09-21T14:23:20.000Z',
        feedbackTruncated: true,
      });
      expect(view?.failureCode).toBe(
        status === 'failed' ? 'harness_error' : undefined,
      );
      // Identity, status and timing — never the transcript or the run's
      // workspace handles.
      for (const hidden of [
        'error',
        'resultText',
        'execId',
        'sessionId',
        'agentSessionId',
        'model',
        'harness',
        'startedBy',
        'seq',
      ]) {
        expect(view).not.toHaveProperty(hidden);
      }
    }

    const asking = await read({
      workflowRun: {
        runId: 'wf-1',
        automation: 'intake',
        status: 'waiting',
        live: true,
        waitingFor: 'ask',
        ask: {
          askId: 'ask-1',
          createdAt: 1_790_000_000_000,
          expiresAt: 1_790_604_800_000,
        },
      },
    });
    expect(asking.workflowRun).toEqual({
      runId: 'wf-1',
      automation: 'intake',
      status: 'waiting',
      live: true,
      waitingFor: 'ask',
      ask: {
        askId: 'ask-1',
        askedAt: '2026-09-21T14:13:20.000Z',
        expiresAt: '2026-09-28T14:13:20.000Z',
      },
    });

    const approving = await read({
      workflowRun: {
        runId: 'wf-2',
        automation: 'intake',
        status: 'waiting',
        live: true,
        waitingFor: 'approval',
        approvalId: 'appr-1',
      },
    });
    expect(approving.workflowRun).toMatchObject({
      waitingFor: 'approval',
      approvalId: 'appr-1',
    });

    const reviewing = await read({
      pendingReview: {
        approvalId: 'rev-1',
        round: 2,
        runId: 'run-2',
        requestedFor: 'user-9',
        reviewer: { kind: 'user', userId: 'user-9' },
        implementationAgentId: 'agent-1',
        evidenceRevision: 'a'.repeat(64),
        createdAt: 1_790_000_600_000,
      },
    });
    expect(reviewing.pendingReview).toEqual({
      approvalId: 'rev-1',
      round: 2,
      runId: 'run-2',
      requestedFor: 'user-9',
      reviewer: { kind: 'user', userId: 'user-9' },
      implementationAgentId: 'agent-1',
      evidenceRevision: 'a'.repeat(64),
      since: '2026-09-21T14:23:20.000Z',
      agentReviewBlockedReason: null,
    });
  });

  it.each([true, false, undefined])(
    'preserves native retry state %s without treating an older reader as a final failure',
    async (retryPending) => {
      const { call } = createHarness({
        workState: () => ({
          agentRuns: [
            run({
              status: 'failed',
              retryPending,
              error: 'private error payload',
              autoRetryArmedAt: 1_790_000_500_000,
              autoRetryRefusedAt: null,
            }),
          ],
          agentRunsHasMore: false,
          workflowRun: null,
          pendingReview: null,
        }),
      });
      const result = await call('task_get', { taskId: 't-0000' });
      const [view] = outputOf(result).agentRuns as Record<string, unknown>[];
      if (retryPending === undefined) {
        expect(view).not.toHaveProperty('retryPending');
      } else {
        expect(view).toHaveProperty('retryPending', retryPending);
      }
      for (const hidden of [
        'error',
        'autoRetryArmedAt',
        'autoRetryRefusedAt',
      ]) {
        expect(view).not.toHaveProperty(hidden);
      }
    },
  );

  it('recovers one stale review-file snapshot with a coherent reread', async () => {
    const reviewA = {
      approvalId: 'a-1',
      round: 1,
      runId: 'r-a',
      reviewer: { kind: 'agent', agentId: 'reviewer-a' },
      requestedFor: null,
      implementationAgentId: 'worker',
      evidenceRevision: 'a'.repeat(64),
      createdAt: 1_790_000_000_000,
    };
    const reviewB = {
      ...reviewA,
      approvalId: 'b-1',
      runId: 'r-b',
      reviewer: { kind: 'agent', agentId: 'reviewer-b' },
      evidenceRevision: 'b'.repeat(64),
    };
    let workRead = 0;
    let fileRead = 0;
    const { call, called } = createHarness({
      workState: () => ({
        agentRuns: [],
        agentRunsHasMore: false,
        workflowRun: null,
        pendingReview: ++workRead === 1 ? reviewA : reviewB,
      }),
      reviewFiles: () => {
        if (++fileRead === 1)
          throw new AppError({ code: 'TASK_REVIEW_STALE', message: 'changed' });
        return { entries: [{ fileId: 'new-file' }], page: { isDone: true } };
      },
    });
    const result = await call('task_get', { taskId: 't-0000' });
    expect(result.status).toBe('ok');
    expect(outputOf(result).reviewFiles).toEqual({
      entries: [{ fileId: 'new-file' }],
      page: { isDone: true },
    });
    expect(outputOf(result).pendingReview).toMatchObject({ approvalId: 'b-1' });
    expect(called('getTaskReviewFilesForAgent')).toHaveLength(2);
    expect(
      called('getTaskReviewFilesForAgent')[1]?.args.expected,
    ).toMatchObject({ approvalId: 'b-1', runId: 'r-b' });
  });

  it('bounds repeated review handoff churn as a recoverable stale result', async () => {
    const review = {
      approvalId: 'a-1',
      round: 1,
      runId: 'r-a',
      reviewer: { kind: 'agent', agentId: 'reviewer-a' },
      requestedFor: null,
      implementationAgentId: 'worker',
      evidenceRevision: 'a'.repeat(64),
      createdAt: 1_790_000_000_000,
    };
    let workRead = 0;
    const { call } = createHarness({
      workState: () => ({
        agentRuns: [],
        agentRunsHasMore: false,
        workflowRun: null,
        pendingReview: {
          ...review,
          approvalId: workRead++ === 0 ? 'a-1' : 'b-1',
          runId: workRead === 1 ? 'r-a' : 'r-b',
          evidenceRevision: workRead === 1 ? 'a'.repeat(64) : 'b'.repeat(64),
        },
      }),
      reviewFiles: () => {
        throw new AppError({ code: 'TASK_REVIEW_STALE', message: 'changed' });
      },
    });
    const result = await call('task_get', { taskId: 't-0000' });
    expect(result).toMatchObject({
      status: 'invalid_args',
      message: expect.stringContaining('TASK_REVIEW_STALE'),
    });
  });

  it('does not rebind a review-file cursor after a stale snapshot', async () => {
    const review = {
      approvalId: 'a-1',
      round: 1,
      runId: 'r-a',
      reviewer: { kind: 'agent', agentId: 'reviewer-a' },
      requestedFor: null,
      implementationAgentId: 'worker',
      evidenceRevision: 'a'.repeat(64),
      createdAt: 1_790_000_000_000,
    };
    const { call } = createHarness({
      workState: () => ({
        agentRuns: [],
        agentRunsHasMore: false,
        workflowRun: null,
        pendingReview: review,
      }),
      reviewFiles: () => {
        throw new AppError({ code: 'TASK_REVIEW_STALE', message: 'changed' });
      },
    });
    const result = await call('task_get', {
      taskId: 't-0000',
      reviewFileCursor: 'cursor',
    });
    expect(result).toMatchObject({
      status: 'invalid_args',
      message: expect.stringContaining('TASK_REVIEW_STALE'),
    });
  });

  it('pages the runs from the reread, not from the read the stale review came with', async () => {
    const review = (approvalId: string, runId: string, revision: string) => ({
      approvalId,
      round: 1,
      runId,
      reviewer: { kind: 'agent', agentId: 'reviewer-a' },
      requestedFor: null,
      implementationAgentId: 'worker',
      evidenceRevision: revision.repeat(64),
      createdAt: 1_790_000_000_000,
    });
    let workRead = 0;
    let fileRead = 0;
    const { call, called } = createHarness({
      // A newer run settled between the two reads: the reread's page starts
      // one run later than the first read's did.
      workState: () =>
        ++workRead === 1
          ? {
              agentRuns: [
                run({ id: 'run-3', seq: 13 }),
                run({ id: 'run-2', seq: 12 }),
              ],
              agentRunsHasMore: true,
              workflowRun: null,
              pendingReview: review('a-1', 'r-a', 'a'),
            }
          : {
              agentRuns: [
                run({ id: 'run-4', seq: 14 }),
                run({ id: 'run-3', seq: 13 }),
              ],
              agentRunsHasMore: true,
              workflowRun: null,
              pendingReview: review('b-1', 'r-b', 'b'),
            },
      reviewFiles: () => {
        if (++fileRead === 1)
          throw new AppError({ code: 'TASK_REVIEW_STALE', message: 'changed' });
        return { entries: [], page: { isDone: true } };
      },
    });
    const result = await call('task_get', { taskId: 't-0000', runLimit: 2 });
    expect(
      (outputOf(result).agentRuns as { runId: string }[]).map(
        (entry) => entry.runId,
      ),
    ).toEqual(['run-4', 'run-3']);
    expect(outputOf(result).pendingReview).toMatchObject({ approvalId: 'b-1' });
    const page = outputOf(result).agentRunsPage as Record<string, unknown>;
    // The next page continues after the oldest run the answer lists (13): a
    // cursor from the first read (12) would skip run 12.
    await call('task_get', {
      taskId: 't-0000',
      runLimit: 2,
      runCursor: page.continueCursor,
    });
    expect(called('getTaskWorkStateForAgent').at(-1)?.args.runsBeforeSeq).toBe(
      13,
    );
  });

  it('answers a failed reread as an error, never the review the stale read came with', async () => {
    const review = {
      approvalId: 'a-1',
      round: 1,
      runId: 'r-a',
      reviewer: { kind: 'agent', agentId: 'reviewer-a' },
      requestedFor: null,
      implementationAgentId: 'worker',
      evidenceRevision: 'a'.repeat(64),
      createdAt: 1_790_000_000_000,
    };
    let workRead = 0;
    const { call } = createHarness({
      workState: () =>
        ++workRead === 1
          ? {
              agentRuns: [],
              agentRunsHasMore: false,
              workflowRun: null,
              pendingReview: review,
            }
          : null,
      reviewFiles: () => {
        throw new AppError({ code: 'TASK_REVIEW_STALE', message: 'changed' });
      },
    });
    const result = await call('task_get', { taskId: 't-0000' });
    expect(result).toMatchObject({
      status: 'error',
      message: expect.stringContaining('could not be read'),
    });
    expect(result).not.toHaveProperty('output');
  });

  it('answers a failed run-state read as an error, never as an idle task', async () => {
    const { harness, call } = createHarness();
    harness.workState = () => {
      throw new Error('connection terminated');
    };
    const thrown = await call('task_get', { taskId: 't-0000' });
    expect(thrown.status).toBe('error');
    expect(thrown).not.toHaveProperty('output');
    harness.workState = () => null;
    const empty = await call('task_get', { taskId: 't-0000' });
    expect(empty).toEqual({
      status: 'error',
      message: expect.stringContaining('do not treat it as idle'),
    });
  });

  it('refuses a task outside the scope before judging its cursors', async () => {
    const { call, called } = createHarness();
    const foreign = await call('task_get', {
      taskId: 't-foreign',
      commentCursor: 'garbage',
    });
    const missing = await call('task_get', { taskId: 'nope' });
    expect(foreign.status).toBe('not_found');
    expect(foreign).toEqual(missing);
    expect(called('getTaskContextForAgent')).toHaveLength(0);
    expect(called('getTaskWorkStateForAgent')).toHaveLength(0);
  });
});

describe('task_get compact occupancy', () => {
  const run = (id: string, status: string) => ({
    id,
    seq: 1,
    agentId: 'worker-1',
    status,
    trigger: 'manual',
    startedAt: 1790000000000,
    launchedAt: null,
    settledAt: status === 'settled' ? 1790000000100 : null,
    waitingForCapacity: false,
    failureCode: null,
    retryPending: false,
    feedback: 'Private full context',
    feedbackTruncated: false,
  });

  it('binds an old requested run and a newer live occupant without full context', async () => {
    const { call, called } = createHarness({
      occupancy: () => ({
        requestedRun: run('old-run', 'settled'),
        currentRun: run('new-run', 'running'),
        workflowRun: null,
      }),
    });
    const answer = await call('task_get', {
      taskId: 't-0000',
      view: 'occupancy',
      requestedRunId: 'old-run',
    });
    expect(answer.status).toBe('ok');
    expect(outputOf(answer)).toMatchObject({
      view: 'occupancy',
      task: { taskId: 't-0000', projectId: 'p-1', status: 'todo' },
      requestedRun: { runId: 'old-run', live: false },
      currentRun: { runId: 'new-run', live: true },
      workflowRun: null,
    });
    expect(called('getTaskOccupancyForAgent')).toEqual([
      {
        name: 'tasks/internal_queries:getTaskOccupancyForAgent',
        args: {
          organizationId: 'org-1',
          projectId: 'p-1',
          taskId: 't-0000',
          requestedRunId: 'old-run',
        },
      },
    ]);
    expect(called('getTaskContextForAgent')).toHaveLength(0);
    expect(called('getTaskWorkStateForAgent')).toHaveLength(0);
    expect(called('getTaskReviewFilesForAgent')).toHaveLength(0);
    expect(JSON.stringify(answer)).not.toContain('Private full context');
    expect(outputOf(answer)).not.toHaveProperty('pendingReview');
    expect(outputOf(answer)).not.toHaveProperty('idle');
    expect(outputOf(answer)).not.toHaveProperty('canStart');
  });

  it.each([
    { view: 'occupancy', taskId: 'x'.repeat(201) },
    { view: 'full' },
    { view: null },
    { requestedRunId: 'run' },
    ...[null, '', ' ', 1, {}, 'x'.repeat(201)].map((requestedRunId) => ({
      view: 'occupancy',
      requestedRunId,
    })),
    ...[
      'commentLimit',
      'commentCursor',
      'runLimit',
      'runCursor',
      'reviewFileCursor',
    ].map((key) => ({ view: 'occupancy', [key]: null })),
  ])(
    'refuses incompatible occupancy arguments before optional reads: %j',
    async (args) => {
      const { call, called } = createHarness();
      expect(
        (await call('task_get', { taskId: 't-0000', ...args })).status,
      ).toBe('invalid_args');
      expect(called('getTaskOccupancyForAgent')).toHaveLength(0);
      expect(called('getTaskContextForAgent')).toHaveLength(0);
    },
  );

  it.each([
    undefined,
    {},
    { currentRun: undefined, workflowRun: null },
    {
      currentRun: { ...run('run', 'running'), retryPending: undefined },
      workflowRun: null,
    },
    { currentRun: run('run', 'unknown'), workflowRun: null },
    {
      currentRun: { ...run('run', 'running'), startedAt: 1e100 },
      workflowRun: null,
    },
    { currentRun: null, workflowRun: {} },
  ])('answers malformed occupancy as unknown: %j', async (raw) => {
    const { call } = createHarness({ occupancy: () => raw });
    const answer = await call('task_get', {
      taskId: 't-0000',
      view: 'occupancy',
    });
    expect(answer.status).toBe('error');
    expect(answer).not.toHaveProperty('output');
    expect(answer.message).toContain('unknown');
  });

  it('does not replace an unavailable requested run with an empty or different run', async () => {
    for (const state of [
      null,
      { currentRun: null, workflowRun: null },
      {
        currentRun: null,
        requestedRun: run('different', 'settled'),
        workflowRun: null,
      },
    ]) {
      const { call } = createHarness({ occupancy: () => state });
      const answer = await call('task_get', {
        taskId: 't-0000',
        view: 'occupancy',
        requestedRunId: 'requested',
      });
      expect(answer.status).toBe(state === null ? 'not_found' : 'error');
      expect(answer).not.toHaveProperty('output');
    }
  });

  it('propagates unavailable reads and preserves a successfully empty observation', async () => {
    const { call, harness } = createHarness();
    expect(
      outputOf(await call('task_get', { taskId: 't-0000', view: 'occupancy' })),
    ).toMatchObject({ currentRun: null, workflowRun: null });
    harness.occupancy = () => {
      throw new Error('database unavailable');
    };
    const answer = await call('task_get', {
      taskId: 't-0000',
      view: 'occupancy',
    });
    expect(answer.status).toBe('error');
    expect(answer).not.toHaveProperty('output');
  });

  it.each([
    { kind: 'project', projectId: 'p-1' },
    { kind: 'org', allowedProjectIds: ['p-1'] },
  ] as const)(
    'preserves task scope before compact reads: %j',
    async (scope) => {
      const { call, called } = createHarness({
        scope:
          scope.kind === 'project'
            ? scope
            : { ...scope, allowedProjectIds: [...scope.allowedProjectIds] },
      });
      const foreign = await call('task_get', {
        taskId: 't-foreign',
        view: 'occupancy',
        requestedRunId: 'foreign-run',
      });
      const missing = await call('task_get', {
        taskId: 'missing',
        view: 'occupancy',
        requestedRunId: 'foreign-run',
      });
      expect(foreign).toEqual(missing);
      expect(foreign.status).toBe('not_found');
      expect(called('getTaskOccupancyForAgent')).toHaveLength(0);
    },
  );

  it('retains queued capacity waits, retry state and person-bound workflow occupancy', async () => {
    const { call } = createHarness({
      occupancy: () => ({
        currentRun: { ...run('queued', 'queued'), waitingForCapacity: true },
        requestedRun: {
          ...run('failed', 'failed'),
          retryPending: false,
          failureCode: 'harness_error',
        },
        workflowRun: {
          runId: 'workflow',
          status: 'waiting',
          live: true,
          waitingFor: 'ask',
          automation: 'private name',
          ask: { question: 'private question' },
        },
      }),
    });
    const answer = outputOf(
      await call('task_get', {
        taskId: 't-0000',
        view: 'occupancy',
        requestedRunId: 'failed',
      }),
    );
    expect(answer).toMatchObject({
      currentRun: {
        runId: 'queued',
        live: true,
        waitingForCapacity: true,
        retryPending: false,
      },
      requestedRun: {
        runId: 'failed',
        live: false,
        retryPending: false,
        failureCode: 'harness_error',
      },
    });
    expect(answer.workflowRun).toEqual({
      runId: 'workflow',
      status: 'waiting',
      live: true,
      waitingFor: 'ask',
    });
    expect(answer.observed).toEqual({
      startedAt: expect.any(String),
      completedAt: expect.any(String),
    });
    expect(JSON.stringify(answer)).not.toContain('private');
  });

  it('measures a smaller response while leaving the full default context intact', async () => {
    const description = 'Synthetic task context. '.repeat(800);
    const { call, called } = createHarness({
      context: () => ({
        task: {
          _id: 't-0000',
          title: 'Fixture',
          status: 'todo',
          projectId: 'p-1',
          description,
        },
        project: { instructions: 'Synthetic policy. '.repeat(800) },
        subtasks: [],
        blockedBy: [],
        comments: [],
        commentsHasMore: false,
      }),
      occupancy: () => ({
        currentRun: run('current', 'running'),
        requestedRun: run('requested', 'settled'),
        workflowRun: null,
      }),
    });
    const full = await call('task_get', { taskId: 't-0000' });
    const compact = await call('task_get', {
      taskId: 't-0000',
      view: 'occupancy',
      requestedRunId: 'requested',
    });
    expect(outputOf(full).description).toBe(description);
    expect(outputOf(full)).not.toHaveProperty('view');
    const fullBytes = Buffer.byteLength(JSON.stringify(full));
    const compactBytes = Buffer.byteLength(JSON.stringify(compact));
    expect(compactBytes).toBeLessThan(fullBytes / 4);
    expect(compactBytes).toBeLessThan(4096);
    expect(called('getTaskContextForAgent')).toHaveLength(1);
    expect(called('getTaskWorkStateForAgent')).toHaveLength(1);
    expect(called('getTaskOccupancyForAgent')).toHaveLength(1);
    console.info('Synthetic task_get bytes', {
      fullBytes,
      compactBytes,
      reduction: 1 - compactBytes / fullBytes,
    });
  });
});

describe('what a full read of a task carries [TASK-R111]', () => {
  beforeEach(() => vi.clearAllMocks());

  const instructions = 'Every task names its customer. '.repeat(400);
  const description = 'The importer drops the last row. '.repeat(45);
  /** A task of a board with long instructions and sixty comments, of which
   * the read hands out the newest as the real one does. */
  const longBoard = (project: Record<string, unknown> | null) => ({
    context: (args: Record<string, unknown>) => ({
      task: {
        _id: 't-0000',
        number: 12,
        title: 'Fix the importer',
        status: 'todo',
        projectId: 'p-1',
        priority: null,
        assigneeType: 'agent',
        assigneeId: 'agent-impl',
        commentCount: 60,
        description,
      },
      project,
      subtasks: [],
      blockedBy: [{ taskId: 't-0001', title: 'Agree', status: 'todo' }],
      blocks: [],
      comments: Array.from({ length: 60 }, (_, index) => ({
        commentId: `m-${index + 1}`,
        authorType: 'user',
        authorId: 'mia',
        body: `Comment ${index + 1}: ${'still the last row. '.repeat(10)}`,
        createdAt: 1_790_000_000_000 + index,
      })).slice(-Number(args.commentLimit)),
      commentsHasMore: true,
      commentsNextBefore: 57,
    }),
  });
  const fleet = { name: 'Fleet', key: 'FL', instructions };

  it('leaves the project’s instructions out of a task run’s read, says how long they are, and stays short', async () => {
    const { call } = createHarness(longBoard(fleet));
    const result = await call('task_get', {
      taskId: 't-0000',
      commentLimit: 3,
    });
    const answer = JSON.stringify(result);
    expect(instructions.length).toBeGreaterThan(12_000);
    expect(answer).not.toContain('Every task names its customer.');
    expect(outputOf(result).project).toEqual({
      name: 'Fleet',
      key: 'FL',
      instructionsOmitted: `${instructions.length} characters; pass includeInstructions: true to read them`,
    });
    // The description, three comments and the frame around them.
    expect(answer.length).toBeLessThan(description.length + 2_500);
    expect(outputOf(result).comments).toHaveLength(3);
  });

  it('names what a decision needs first and the long texts last', async () => {
    const { call } = createHarness(longBoard(fleet));
    for (const args of [{}, { includeInstructions: true }]) {
      const output = outputOf(
        await call('task_get', { taskId: 't-0000', commentLimit: 3, ...args }),
      );
      expect(Object.keys(output).slice(0, 4)).toEqual([
        'task',
        'blockedBy',
        'blocks',
        'comments',
      ]);
      expect(Object.keys(output).slice(-2)).toEqual(['description', 'project']);
      expect(output.task).not.toHaveProperty('description');
    }
  });

  it('names priority and assignee even when nothing is set, and counts the whole discussion', async () => {
    const { call } = createHarness(longBoard(fleet));
    const { task } = outputOf(
      await call('task_get', { taskId: 't-0000', commentLimit: 3 }),
    );
    expect(task).toMatchObject({
      title: 'Fix the importer',
      status: 'todo',
      priority: null,
      assigneeType: 'agent',
      assigneeId: 'agent-impl',
      commentCount: 60,
    });
  });

  it('hands the instructions whole to who asks, and to an automation’s agent step, whose turn carries none', async () => {
    const { call } = createHarness(longBoard(fleet));
    const projectOf = async (
      callArgs: Record<string, unknown>,
      options?: { taskRun?: boolean },
    ) =>
      outputOf(
        await call('task_get', { taskId: 't-0000', ...callArgs }, options),
      ).project;
    expect(await projectOf({ includeInstructions: true })).toEqual(fleet);
    expect(await projectOf({}, { taskRun: false })).toEqual(fleet);
    expect(
      await projectOf({ includeInstructions: false }, { taskRun: false }),
    ).toHaveProperty('instructionsOmitted');
  });

  it.each([
    [{ name: 'Fleet' }, { name: 'Fleet' }],
    [{ name: 'Fleet', instructions: '' }, { name: 'Fleet' }],
    [null, null],
  ])(
    'says nothing of instructions a project does not have (%j)',
    async (project, expected) => {
      const { call } = createHarness(longBoard(project));
      expect(
        outputOf(await call('task_get', { taskId: 't-0000' })).project,
      ).toEqual(expected);
    },
  );

  it('keeps the compact run view free of them', async () => {
    const { call } = createHarness(longBoard(fleet));
    expect(
      (
        await call('task_get', {
          taskId: 't-0000',
          view: 'occupancy',
          includeInstructions: true,
        })
      ).status,
    ).toBe('invalid_args');
  });
});

describe('the labels an agent reads on a task [TASK-R83]', () => {
  beforeEach(() => vi.clearAllMocks());

  it('task_find carries each row’s labels as the read answered them, [] for none', async () => {
    const board = tiedBoard(3);
    board[0]!.labels = ['blocked', 'hold', 'Needs-human'];
    board[1]!.labels = [];
    const { call } = createHarness({ board });
    const result = await call('task_find', {});
    expect(result.status).toBe('ok');
    const rows = outputOf(result).tasks as Record<string, unknown>[];
    expect(rows.map((row) => row.labels)).toEqual([
      ['blocked', 'hold', 'Needs-human'],
      [],
      undefined,
    ]);
    // A row the read gave no labels says nothing, never "none".
    expect(rows[2]).not.toHaveProperty('labels');
  });

  it('task_get carries the task’s labels; the occupancy view leaves them out', async () => {
    const { call } = createHarness({
      context: () => ({
        task: {
          _id: 't-0000',
          title: 'Renew the certificate',
          status: 'todo',
          projectId: 'p-1',
          labels: ['hold', 'Needs-human'],
        },
        project: { name: 'Fleet' },
        subtasks: [],
        blockedBy: [],
        comments: [],
        commentsHasMore: false,
      }),
    });
    const full = await call('task_get', { taskId: 't-0000' });
    expect(full.status).toBe('ok');
    expect(outputOf(full).task).toMatchObject({
      taskId: 't-0000',
      labels: ['hold', 'Needs-human'],
    });
    const compact = await call('task_get', {
      taskId: 't-0000',
      view: 'occupancy',
    });
    expect(compact.status).toBe('ok');
    expect(outputOf(compact).task).not.toHaveProperty('labels');
  });
});
