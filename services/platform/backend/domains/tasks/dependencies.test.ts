import type { Sql, TransactionSql } from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  countOpenTaskBlockers,
  readAgentTaskBlockers,
  readAgentTaskBlocks,
  tasksWaitingFor,
} from './dependencies.ts';

/** A tag that answers the same rows to every statement and keeps what it was
 * asked; the SQL itself runs in `backend:integration`. */
function answering(rows: readonly Record<string, unknown>[]) {
  const asked: { text: string; values: unknown[] }[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    asked.push({ text: strings.join('?').replaceAll(/\s+/g, ' '), values });
    return Promise.resolve(rows);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tag is all these reads call
  return { sql: tag as unknown as Sql & TransactionSql, asked };
}

describe('the tasks that wait for a task', () => {
  const waiting = async (links: readonly (readonly [string, string])[]) =>
    [
      ...(await tasksWaitingFor(
        answering(
          links.map(([blockerTaskId, blockedTaskId]) => ({
            blockerTaskId,
            blockedTaskId,
          })),
        ).sql,
        'project',
        'a',
      )),
    ].sort();

  it.each([
    ['nothing waits', [], ['a']],
    ['its own blockers do not count', [['x', 'a']], ['a']],
    [
      'through others, along both arms of a fork',
      [
        ['a', 'b'],
        ['a', 'c'],
        ['b', 'd'],
        ['c', 'd'],
        ['d', 'e'],
        ['y', 'z'],
      ],
      ['a', 'b', 'c', 'd', 'e'],
    ],
    // No writer lets a circle in; one that is there anyway must not hang it.
    [
      'a circle that is already there ends',
      [
        ['a', 'b'],
        ['b', 'a'],
      ],
      ['a', 'b'],
    ],
  ] as const)('%s', async (_case, links, expected) => {
    expect(await waiting(links)).toEqual(expected);
  });
});

describe('the linked tasks an agent reads', () => {
  const blocker = {
    taskId: 'b-1',
    number: null,
    title: 'First',
    status: 'todo',
    archived: false,
  };
  const task = { id: 't', organizationId: 'org', projectId: 'project' };

  it('names an unfinished blocker somebody archived, and marks only that one', async () => {
    const { sql } = answering([
      { ...blocker, number: 4 },
      { ...blocker, taskId: 'b-2', archived: true },
    ]);
    expect(await readAgentTaskBlockers(sql, task)).toEqual({
      blockedBy: [
        { taskId: 'b-1', number: 4, title: 'First', status: 'todo' },
        { taskId: 'b-2', title: 'First', status: 'todo', archived: true },
      ],
    });
  });

  it('names the tasks that wait for one in the same shape [TASK-R110]', async () => {
    const { sql } = answering([{ ...blocker, number: 4 }]);
    expect(await readAgentTaskBlocks(sql, task)).toEqual({
      blocks: [{ taskId: 'b-1', number: 4, title: 'First', status: 'todo' }],
    });
  });

  it('says where either list was cut', async () => {
    const { sql } = answering(Array.from({ length: 26 }, () => blocker));
    const blockers = await readAgentTaskBlockers(sql, task);
    expect(blockers.blockedBy).toHaveLength(25);
    expect(blockers.blockedByTruncated).toBe(true);
    const blocks = await readAgentTaskBlocks(sql, task);
    expect(blocks.blocks).toHaveLength(25);
    expect(blocks.blocksTruncated).toBe(true);
  });
});

describe('the count of open blockers on a page [TASK-R110]', () => {
  it('asks once for the whole page, in the organization, and never for an empty page', async () => {
    const { sql, asked } = answering([{ taskId: 't-1', open: 2 }]);
    expect(await countOpenTaskBlockers(sql, 'org', ['t-1', 't-2'])).toEqual(
      new Map([['t-1', 2]]),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.values).toEqual(['org', ['t-1', 't-2']]);
    expect(await countOpenTaskBlockers(sql, 'org', [])).toEqual(new Map());
    expect(asked).toHaveLength(1);
  });
});
