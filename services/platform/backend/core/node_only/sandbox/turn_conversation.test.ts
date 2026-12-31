/**
 * Where a turn finds the conversation it is to continue, on a harness that
 * keeps one file per conversation family (OpenCode): the family's own file,
 * the one the workspace shared before families had files of their own, or
 * nowhere any more; and whose files a workspace keeps.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const MIB = 1024 * 1024;

const io = vi.hoisted(() => ({
  /** The sizes OpenCode's data folder lists, by name; null when there is
   * none. */
  files: null as Record<string, number> | null,
  listed: [] as Array<{ sessionId: string; dir: string }>,
  deleted: [] as string[][],
  failure: undefined as Error | undefined,
  removalFailure: undefined as Error | undefined,
}));

vi.mock('./helpers/session_client', () => ({
  sessionListFiles: async (sessionId: string, dir: string) => {
    io.listed.push({ sessionId, dir });
    if (io.failure !== undefined) throw io.failure;
    return io.files === null
      ? null
      : Object.entries(io.files).map(([name, size], index) => ({
          name,
          type: name === 'log' ? 'dir' : 'file',
          size,
          mtimeMs: index,
        }));
  },
  sessionDeleteFiles: async (_sessionId: string, paths: string[]) => {
    io.deleted.push(paths);
    if (io.removalFailure !== undefined) throw io.removalFailure;
    return { deleted: paths, skipped: [] };
  },
}));

const { conversationName, listKeptConversations, prepareTurnConversation } =
  await import('./turn_conversation');

const FOLDER = '/agent/.runtime/home/.local/share/opencode';
const TURN = {
  sessionId: 'pa-scribe',
  harness: 'opencode',
  family: 'task-1',
} as const;
const RESUMED = { ...TURN, resume: 'ses_1' };

beforeEach(() => {
  io.files = null;
  io.listed = [];
  io.deleted = [];
  io.failure = undefined;
  io.removalFailure = undefined;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('where a turn finds the conversation it continues', () => {
  it('is its family’s own file once that exists', async () => {
    io.files = {
      log: 0,
      'opencode.db': 512 * MIB,
      'conversation-task-1.db': 384 * MIB,
      'conversation-task-1.db-wal': MIB,
    };
    expect(await prepareTurnConversation(RESUMED)).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
    });
    expect(io.listed).toEqual([{ sessionId: 'pa-scribe', dir: FOLDER }]);
    expect(io.deleted).toEqual([]);
  });

  it('is the shared file for a handle from before the family had one', async () => {
    // Another task has moved on already; this one has not.
    io.files = {
      log: 0,
      'opencode.db': 300 * MIB,
      'opencode.db-wal': 4 * MIB,
      'conversation-task-2.db': 1,
    };
    expect(await prepareTurnConversation(RESUMED)).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
      inSharedStore: true,
    });
  });

  it.each([
    ['neither file is there', { log: 0, 'conversation-task-2.db': 1 }],
    ['OpenCode never ran in the workspace', null],
    ['the shared file is too large to go on in', { 'opencode.db': 512 * MIB }],
    [
      'what the shared file has yet to take in is',
      { 'opencode.db': 1, 'opencode.db-wal': 385 * MIB },
    ],
  ])('is nowhere, and the turn starts afresh, when %s', async (_, files) => {
    io.files = files;
    expect(await prepareTurnConversation(RESUMED)).toEqual({
      conversation: 'task-1',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('starting afresh'),
    );
    // The shared file holds other tasks' conversations: it is not touched.
    expect(io.deleted).toEqual([]);
  });

  it('stays the family’s own when the workspace cannot be listed', async () => {
    io.failure = new Error('sandbox session files list failed (502)');
    expect(await prepareTurnConversation(RESUMED)).toEqual({
      conversation: 'task-1',
      resume: 'ses_1',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be listed'),
      io.failure,
    );
  });

  it('costs a harness without such a file no look', async () => {
    expect(
      await prepareTurnConversation({
        ...TURN,
        harness: 'claude-code',
        resume: 'b2e1',
      }),
    ).toEqual({ conversation: 'task-1', resume: 'b2e1' });
    expect(io.listed).toEqual([]);
  });
});

describe('the file a turn starts afresh in', () => {
  const own = {
    'conversation-task-1.db': MIB,
    'conversation-task-1.db-shm': 1,
    'conversation-task-1.db-wal': MIB,
  };
  const ownPaths = Object.keys(own).map((name) => `${FOLDER}/${name}`);

  it('is empty: what an earlier conversation of the family wrote is gone, and nobody else’s', async () => {
    io.files = { 'opencode.db': 1, ...own, 'conversation-task-12.db': 1 };
    expect(await prepareTurnConversation(TURN)).toEqual({
      conversation: 'task-1',
    });
    expect(io.deleted).toEqual([ownPaths]);
  });

  it.each(['conversation-task-1.db', 'conversation-task-1.db-wal'])(
    'replaces a conversation that has filled %s, before a turn can meet the limit [TASK-R102]',
    async (name) => {
      io.files = { ...own, [name]: 384 * MIB + 1 };
      expect(await prepareTurnConversation(RESUMED)).toEqual({
        conversation: 'task-1',
      });
      expect(io.deleted).toEqual([ownPaths]);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining(`has filled its file (${384 * MIB + 1} bytes)`),
      );
    },
  );

  it('is started in even where the old one could not be removed', async () => {
    io.files = { ...own };
    io.removalFailure = new Error('sandbox session files delete failed (502)');
    expect(await prepareTurnConversation(TURN)).toEqual({
      conversation: 'task-1',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('continuing'),
      io.removalFailure,
    );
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
    io.files = {
      log: 0,
      'opencode.db': 1,
      'opencode.db-wal': 1,
      'conversation-task-1.db': 1,
      'conversation-task-2.db': 1,
      'conversation-task-1.db-shm': 1,
      'conversation-task-1.db-wal': 1,
      'conversation-task-1.dbx': 1,
      'conversation-.db': 1,
      'notes.txt': 1,
    };
    expect(await listKeptConversations('pa-scribe')).toEqual([
      {
        conversation: 'task-1',
        paths: [
          `${FOLDER}/conversation-task-1.db`,
          `${FOLDER}/conversation-task-1.db-shm`,
          `${FOLDER}/conversation-task-1.db-wal`,
        ],
        mtimeMs: 6,
      },
      {
        conversation: 'task-2',
        paths: [`${FOLDER}/conversation-task-2.db`],
        mtimeMs: 4,
      },
    ]);
  });

  it('is nobody’s where OpenCode never ran', async () => {
    expect(await listKeptConversations('pa-scribe')).toEqual([]);
  });
});
