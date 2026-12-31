/**
 * Where a turn finds the conversation it is to continue, on a harness that
 * keeps one file per conversation family (OpenCode): the family's own file,
 * the one the workspace shared before families had files of their own, or
 * nowhere any more; and whose files a workspace keeps.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  /** The names OpenCode's data folder lists; null when there is none. */
  names: null as string[] | null,
  listed: [] as Array<{ sessionId: string; dir: string }>,
  failure: undefined as Error | undefined,
}));

vi.mock('./helpers/session_client', () => ({
  sessionListFiles: async (sessionId: string, dir: string) => {
    io.listed.push({ sessionId, dir });
    if (io.failure !== undefined) throw io.failure;
    return (
      io.names?.map((name, index) => ({
        name,
        type: name === 'log' ? 'dir' : 'file',
        size: 1,
        mtimeMs: index,
      })) ?? null
    );
  },
}));

const { conversationName, listKeptConversations, locateTurnConversation } =
  await import('./turn_conversation');

const TURN = {
  sessionId: 'pa-scribe',
  harness: 'opencode',
  family: 'task-1',
} as const;

beforeEach(() => {
  io.names = null;
  io.listed = [];
  io.failure = undefined;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('where a turn finds the conversation it continues', () => {
  it('is its family’s own file once that exists', async () => {
    io.names = ['log', 'opencode.db', 'conversation-task-1.db'];
    expect(await locateTurnConversation({ ...TURN, resume: 'ses_1' })).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
    });
    expect(io.listed).toEqual([
      {
        sessionId: 'pa-scribe',
        dir: '/agent/.runtime/home/.local/share/opencode',
      },
    ]);
  });

  it('is the shared file for a handle from before the family had one', async () => {
    // Another task has moved on already; this one has not.
    io.names = ['log', 'opencode.db', 'conversation-task-2.db'];
    expect(await locateTurnConversation({ ...TURN, resume: 'ses_1' })).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
      inSharedStore: true,
    });
  });

  it.each([
    ['neither file is there', ['log', 'conversation-task-2.db']],
    ['OpenCode never ran in the workspace', null],
  ])('is nowhere, and the turn starts afresh, when %s', async (_, names) => {
    io.names = names;
    expect(await locateTurnConversation({ ...TURN, resume: 'ses_1' })).toEqual({
      conversation: 'task-1',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('starting afresh'),
    );
  });

  it('stays the family’s own when the workspace cannot be listed', async () => {
    io.failure = new Error('sandbox session files list failed (502)');
    expect(await locateTurnConversation({ ...TURN, resume: 'ses_1' })).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be listed'),
      io.failure,
    );
  });

  it('costs a fresh turn, and a harness without such a file, no look', async () => {
    expect(await locateTurnConversation(TURN)).toEqual({
      conversation: 'task-1',
    });
    expect(
      await locateTurnConversation({
        ...TURN,
        harness: 'claude-code',
        resume: 'b2e1',
      }),
    ).toEqual({ conversation: 'task-1', resume: 'b2e1' });
    expect(io.listed).toEqual([]);
  });
});

describe('the name of a conversation family', () => {
  it('keeps a task’s id and a step’s own name', () => {
    const task = '5f0c2f6e-6f0f-4c55-9d5e-0d3f6a1f7f10';
    expect(conversationName(task)).toBe(task);
    expect(conversationName('book_invoice')).toBe('book_invoice');
  });

  it('tells the steps of a repeated subautomation apart, in letters a file name takes', () => {
    const names = [
      'review[0:1]/book',
      'review[1:1]/book',
      'review[0:1]/check',
      'x'.repeat(65),
    ].map(conversationName);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^sha256-[0-9a-f]{64}$/);
  });
});

describe('whose conversations a workspace keeps', () => {
  it('names each family once, with the files its database keeps beside it', async () => {
    io.names = [
      'log',
      'opencode.db',
      'opencode.db-wal',
      'conversation-task-1.db',
      'conversation-task-2.db',
      'conversation-task-1.db-shm',
      'conversation-task-1.db-wal',
      'conversation-task-1.dbx',
      'conversation-.db',
      'notes.txt',
    ];
    const folder = '/agent/.runtime/home/.local/share/opencode';
    expect(await listKeptConversations('pa-scribe')).toEqual([
      {
        conversation: 'task-1',
        paths: [
          `${folder}/conversation-task-1.db`,
          `${folder}/conversation-task-1.db-shm`,
          `${folder}/conversation-task-1.db-wal`,
        ],
        mtimeMs: 6,
      },
      {
        conversation: 'task-2',
        paths: [`${folder}/conversation-task-2.db`],
        mtimeMs: 4,
      },
    ]);
  });

  it('is nobody’s where OpenCode never ran', async () => {
    expect(await listKeptConversations('pa-scribe')).toEqual([]);
  });
});
