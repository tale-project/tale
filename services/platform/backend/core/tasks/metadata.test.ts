import { describe, expect, it } from 'vitest';

import {
  TASK_BLOCKER_CHANGES_MAX,
  taskMetadataPatchSchema,
} from './metadata.ts';

const ids = (count: number, prefix = 'blocker') =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe('task metadata patch boundary', () => {
  it.each([
    { priority: null, expected: { priority: 'p1' } },
    { priority: 'p0', expected: { priority: null } },
    { agentId: null, expected: { assignee: { type: 'agent', id: 'old' } } },
    { agentId: 'next', expected: { assignee: null } },
    {
      priority: 'p1',
      agentId: 'next',
      expected: { priority: 'p3', assignee: { type: 'user', id: 'person' } },
    },
  ])('preserves explicit clears and expected field values (%j)', (patch) => {
    expect(taskMetadataPatchSchema.parse({ taskId: 'task', ...patch })).toEqual(
      { taskId: 'task', ...patch },
    );
  });

  it.each([
    {},
    { expected: {} },
    { priority: 'p1', expected: {} },
    { agentId: null, expected: {} },
    { priority: null, expected: { priority: null, assignee: null } },
    { agentId: 'next', expected: { priority: null, assignee: null } },
    { priority: 'high', expected: { priority: null } },
    { agentId: '', expected: { assignee: null } },
    { agentId: 'next', expected: { assignee: { type: 'user' } } },
    { agentId: 'next', expected: { assignee: { type: 'robot', id: 'old' } } },
    {
      agentId: 'next',
      expected: { assignee: { type: 'app', id: 'old', extra: true } },
    },
    { priority: 'p1', expected: { priority: null }, status: 'done' },
    { priority: 'p1', expected: { priority: null }, reviewerUserId: 'person' },
    { priority: 'p1', expected: { priority: null }, actorId: 'forged' },
  ])(
    'refuses omitted expectations and protected or malformed fields (%j)',
    (patch) => {
      expect(
        taskMetadataPatchSchema.safeParse({ taskId: 'task', ...patch }).success,
      ).toBe(false);
    },
  );

  it.each([
    { blockedBy: { add: ['first'] } },
    { blockedBy: { remove: ['first'] } },
    { blockedBy: { add: ['first', 'second'], remove: ['third'] } },
    { blockedBy: { add: ids(TASK_BLOCKER_CHANGES_MAX) } },
    {
      priority: 'p1',
      agentId: 'next',
      blockedBy: { add: ['first'] },
      expected: { priority: null, assignee: null },
    },
    // Empty lists change no link; they are no change of their own either.
    {
      priority: 'p1',
      blockedBy: { add: [], remove: [] },
      expected: { priority: null },
    },
  ])(
    'takes blockers alone or beside other changes, without an expectation (%j) [TASK-R110]',
    (patch) => {
      expect(
        taskMetadataPatchSchema.parse({ taskId: 'task', ...patch }),
      ).toEqual({ taskId: 'task', ...patch });
    },
  );

  it.each([
    { blockedBy: {} },
    { blockedBy: { add: [], remove: [] } },
    { blockedBy: null },
    { blockedBy: ['first'] },
    { blockedBy: { add: 'first' } },
    { blockedBy: { add: [''] } },
    { blockedBy: { add: [7] } },
    { blockedBy: { add: ['first'], replace: ['second'] } },
    { blockedBy: { add: ['first'], remove: ['first'] } },
    { blockedBy: { add: ids(TASK_BLOCKER_CHANGES_MAX + 1) } },
    {
      blockedBy: {
        add: ids(TASK_BLOCKER_CHANGES_MAX),
        remove: ids(1, 'other'),
      },
    },
    { blockedBy: { add: ['first'] }, priority: 'p1' },
    { blockedBy: { add: ['first'] }, agentId: 'next', expected: {} },
    { blockedBy: { add: ['first'] }, expected: { priority: null } },
    { blocks: { add: ['first'] } },
  ])(
    'refuses blockers it cannot read, too many, both added and removed, or a field without its expectation (%j) [TASK-R110]',
    (patch) => {
      expect(
        taskMetadataPatchSchema.safeParse({ taskId: 'task', ...patch }).success,
      ).toBe(false);
    },
  );
});
