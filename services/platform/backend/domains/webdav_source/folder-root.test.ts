// @vitest-environment node

/**
 * Where a project's synced folder is at the start of a run. The server is a
 * fake provider that answers what a server does: the id of the folder at a
 * path, and the subfolder of a parent that carries an id. What is held here is
 * what a sync does with those answers — follow a folder to its new name, say
 * exactly why it cannot, and write nothing it cannot prove.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  decodeSession,
  encodeSession,
  type WebdavSession,
} from '../../core/webdav_source/client.ts';
import {
  WebdavSourceError,
  folderKey,
  folderScope,
  webdavItemId,
} from '../../core/webdav_source/connection.ts';
import type {
  FolderIdentityProvider,
  RemoteFolder,
} from '../../core/webdav_source/folder_identity.ts';
import type { SyncConfigRow } from '../onedrive/service.ts';
import { resolveFolderRoot } from './folder-root.ts';

const BASE = 'https://nas.example.com:5006';
const KEY = folderKey(
  folderScope({
    memberId: 'ada',
    parentRemoteId: 'oc-fileid:100',
    normalizedBase: BASE,
  }),
  'oc-fileid:1234',
);

const session: WebdavSession = {
  baseUrl: BASE,
  authorization: 'Basic x',
  operatorAllowed: false,
  runId: 'run-1',
};
const token = encodeSession(session);

const CONFIG: SyncConfigRow = {
  id: 'cfg-1',
  organizationId: 'org-1',
  userId: 'ada',
  itemType: 'folder',
  itemId: KEY,
  itemName: 'Alpha',
  itemPath: null,
  targetBucket: 'documents',
  storagePrefix: null,
  teamId: null,
  status: 'active',
  lastSyncAt: null,
  lastSyncStatus: 'success',
  errorMessage: null,
  errorSince: null,
  failureNotifiedAt: null,
  projectId: 'proj-1',
  projectArchivedAt: null,
  remoteId: 'oc-fileid:1234',
  parentPath: '/Projects',
};

interface Statement {
  text: string;
  values: unknown[];
}

/** A statement recorder: what the lookup wrote, as the text and parameters. */
function recordingSql(): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    statements.push({
      text: strings.join('$').replace(/\s+/g, ' ').trim(),
      values,
    });
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: tag as unknown as Sql, statements };
}

const notFound = () =>
  new WebdavSourceError('NOT_FOUND', '"/Projects/Alpha" was not found.');

/** A server's answers, as a provider holds them. */
function server(
  overrides: Partial<{
    readFolderId: FolderIdentityProvider['readFolderId'];
    resolveById: FolderIdentityProvider['resolveById'];
  }> = {},
) {
  // Every answer is a spy, the given one or the default: the folder is where
  // it was, with its id, and no other folder has one.
  const readFolderId = vi.fn<FolderIdentityProvider['readFolderId']>(
    overrides.readFolderId ?? (() => Promise.resolve('oc-fileid:1234')),
  );
  const resolveById = vi.fn<FolderIdentityProvider['resolveById']>(
    overrides.resolveById ?? (() => Promise.resolve(null)),
  );
  const provider: FolderIdentityProvider = {
    listSubfolders: () => Promise.reject(new Error('not asked')),
    readFolderId,
    resolveById,
  };
  return { provider, readFolderId, resolveById };
}

/** What a run was told: the session it carries from now on, or why not. */
async function resolved(
  config: SyncConfigRow,
  provider: FolderIdentityProvider,
  from: string = token,
) {
  const { sql, statements } = recordingSql();
  const answer = await resolveFolderRoot(sql, config, from, provider);
  return {
    answer,
    statements,
    session: answer.success ? decodeSession(answer.token) : null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('a project’s sync finds its folder at the start of a run [WDSRC-R36]', () => {
  it('carries on at the path it saw the folder at when the folder still has its id, after one request and no write [WDSRC-R36]', async () => {
    const s = server();

    const { session: carried, statements } = await resolved(CONFIG, s.provider);

    expect(carried?.root).toEqual({ key: KEY, path: '/Projects/Alpha' });
    expect(s.readFolderId).toHaveBeenCalledOnce();
    expect(s.readFolderId).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: BASE }),
      '/Projects/Alpha',
    );
    expect(s.resolveById).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it('keeps the connection and the run it was given, and adds only where the folder is [WDSRC-R36]', async () => {
    const { session: carried } = await resolved(CONFIG, server().provider);

    expect(carried).toEqual({
      ...session,
      root: { key: KEY, path: '/Projects/Alpha' },
    });
  });

  it('finds a folder renamed on the server by its id, takes the run to its new name and remembers it [WDSRC-R36]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: () =>
        Promise.resolve<RemoteFolder>({
          name: 'Alpha 2027',
          path: '/Projects/Alpha 2027',
          remoteId: 'oc-fileid:1234',
        }),
    });

    const { session: carried, statements } = await resolved(CONFIG, s.provider);

    expect(carried?.root).toEqual({ key: KEY, path: '/Projects/Alpha 2027' });
    // The row says what the folder is called now, and nothing else of it.
    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).toContain(
      'UPDATE app.webdav_sync_configs SET item_name = $',
    );
    expect(statements[0]?.values).toContain('Alpha 2027');
    expect(statements[0]?.values).toContain('cfg-1');
    expect(statements[0]?.values).toContain('org-1');
    // The sync's identity is not what is written: the key, the id and the
    // parent stay exactly as the row had them.
    expect(statements[0]?.text).not.toContain('item_id');
    expect(statements[0]?.text).not.toContain('remote_id');
    expect(statements[0]?.text).not.toContain('parent_path');
  });

  it('looks the id up in the folder the sync sits under, and asks the server nothing else [WDSRC-R36]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: vi.fn(() =>
        Promise.resolve<RemoteFolder>({
          name: 'Alpha 2027',
          path: '/Projects/Alpha 2027',
          remoteId: 'oc-fileid:1234',
        }),
      ),
    });

    await resolved(CONFIG, s.provider);

    expect(s.resolveById).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: BASE }),
      '/Projects',
      'oc-fileid:1234',
    );
  });

  it('finds a folder whose name another folder took: the name now holds another id [WDSRC-R36]', async () => {
    // Alpha and Beta swapped names: `/Projects/Alpha` is Beta's folder now.
    const s = server({
      readFolderId: () => Promise.resolve('oc-fileid:1235'),
      resolveById: () =>
        Promise.resolve<RemoteFolder>({
          name: 'Beta',
          path: '/Projects/Beta',
          remoteId: 'oc-fileid:1234',
        }),
    });

    const { session: carried, statements } = await resolved(CONFIG, s.provider);

    expect(carried?.root?.path).toBe('/Projects/Beta');
    expect(statements[0]?.values).toContain('Beta');
  });

  it('finds the folder under its new name when a file has its old name [WDSRC-R36]', async () => {
    // The old name now holds a file: the server says no folder is there.
    const s = server({
      readFolderId: () =>
        Promise.reject(
          new WebdavSourceError(
            'NOT_FOUND',
            '"/Projects/Alpha" is not a folder.',
          ),
        ),
      resolveById: () =>
        Promise.resolve<RemoteFolder>({
          name: 'Alpha (old)',
          path: '/Projects/Alpha (old)',
          remoteId: 'oc-fileid:1234',
        }),
    });

    const { session: carried } = await resolved(CONFIG, s.provider);

    expect(carried?.root?.path).toBe('/Projects/Alpha (old)');
  });

  it('follows two folders renamed in one run, each by its own id [WDSRC-R36]', async () => {
    const renamed: Record<string, RemoteFolder> = {
      'oc-fileid:1234': {
        name: 'Alpha 2027',
        path: '/Projects/Alpha 2027',
        remoteId: 'oc-fileid:1234',
      },
      'oc-fileid:1235': {
        name: 'Beta 2027',
        path: '/Projects/Beta 2027',
        remoteId: 'oc-fileid:1235',
      },
    };
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: (_session, _parent, id) =>
        Promise.resolve(renamed[id] ?? null),
    });
    const beta: SyncConfigRow = {
      ...CONFIG,
      id: 'cfg-2',
      itemId: folderKey(
        folderScope({
          memberId: 'ada',
          parentRemoteId: 'oc-fileid:100',
          normalizedBase: BASE,
        }),
        'oc-fileid:1235',
      ),
      itemName: 'Beta',
      remoteId: 'oc-fileid:1235',
    };

    const first = await resolved(CONFIG, s.provider);
    const second = await resolved(beta, s.provider);

    expect(first.session?.root?.path).toBe('/Projects/Alpha 2027');
    expect(second.session?.root?.path).toBe('/Projects/Beta 2027');
    expect(second.session?.root?.key).toBe(beta.itemId);
    expect(first.statements[0]?.values).toContain('cfg-1');
    expect(second.statements[0]?.values).toContain('cfg-2');
  });

  it('writes nothing when the folder is found under the name it was seen by [WDSRC-R36]', async () => {
    // The id was not read at the path (a server that answered no id for it),
    // but the listing of the parent holds the folder under the same name.
    const s = server({
      readFolderId: () => Promise.resolve(null),
      resolveById: () =>
        Promise.resolve<RemoteFolder>({
          name: 'Alpha',
          path: '/Projects/Alpha',
          remoteId: 'oc-fileid:1234',
        }),
    });

    const { session: carried, statements } = await resolved(CONFIG, s.provider);

    expect(carried?.root?.path).toBe('/Projects/Alpha');
    expect(statements).toEqual([]);
  });

  it('looks for the folder at the root of the server when it sits there [WDSRC-R36]', async () => {
    const s = server();

    await resolved({ ...CONFIG, parentPath: '/' }, s.provider);

    expect(s.readFolderId).toHaveBeenCalledWith(expect.anything(), '/Alpha');
  });

  it('is not asked of a sync known by its path, which reads the path it names [WDSRC-R36]', async () => {
    const s = server();
    const byPath = webdavItemId(BASE, '/Projects/Alpha');

    const { answer, statements } = await resolved(
      { ...CONFIG, itemId: byPath },
      s.provider,
    );

    expect(answer).toEqual({ success: true, token });
    expect(s.readFolderId).not.toHaveBeenCalled();
    expect(s.resolveById).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });
});

describe('a project’s sync that cannot find its folder fails and removes nothing [WDSRC-R37]', () => {
  const failed = async (
    config: SyncConfigRow,
    provider: FolderIdentityProvider,
  ) => {
    const { answer, statements } = await resolved(config, provider);
    if (answer.success) throw new Error('expected the lookup to fail');
    return { error: answer.error, statements };
  };

  it('says that no folder of the parent has the id, when the folder was moved out of it or deleted, and writes nothing [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: () => Promise.resolve(null),
    });

    const { error, statements } = await failed(CONFIG, s.provider);

    expect(error).toContain('No folder inside "/Projects" has the id');
    expect(error).toContain('moved out of "/Projects" or deleted');
    expect(error).toContain('Nothing was removed');
    // No screen stops a project's sync: the way to end it is to archive the
    // project, which a run answers by resting.
    expect(error).toContain('archive the project to stop the sync trying');
    expect(error).not.toContain('stopped');
    expect(statements).toEqual([]);
  });

  it('does not take a new folder with the old name for the folder, and never follows by name [WDSRC-R37]', async () => {
    // Deleted and made again: the name is there, with another id, and no
    // folder of the parent has the id the sync was made for.
    const s = server({
      readFolderId: () => Promise.resolve('oc-fileid:9999'),
      resolveById: () => Promise.resolve(null),
    });

    const { error, statements } = await failed(CONFIG, s.provider);

    expect(error).toContain('No folder inside "/Projects" has the id');
    expect(statements).toEqual([]);
    expect(s.resolveById).toHaveBeenCalledWith(
      expect.anything(),
      '/Projects',
      'oc-fileid:1234',
    );
  });

  it('does not take the folder at its old name for the folder when the server gives it no id this time [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () => Promise.resolve(null),
      resolveById: () => Promise.resolve(null),
    });

    const { error } = await failed(CONFIG, s.provider);

    expect(error).toContain('or the server no longer gives folders an id');
  });

  it('says the parent is gone, and what to do about its name, when the parent was renamed too [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: () =>
        Promise.reject(
          new WebdavSourceError('NOT_FOUND', '"/Projects" was not found.'),
        ),
    });

    const { error, statements } = await failed(CONFIG, s.provider);

    expect(error).toContain('The folder "/Projects"');
    expect(error).toContain('was not found on the server');
    expect(error).toContain('base folder of the automation');
    expect(error).toContain('Nothing was removed');
    expect(statements).toEqual([]);
  });

  it('removes nothing, and says why, when the parent holds more folders than a listing carries and the id is not in it [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: () =>
        Promise.reject(
          new WebdavSourceError(
            'LISTING_TOO_LARGE',
            'The folder "/Projects" holds more subfolders than one listing carries, so whether the folder with that id is still in it cannot be told.',
          ),
        ),
    });

    const { error, statements } = await failed(CONFIG, s.provider);

    expect(error).toContain('more than one listing carries');
    expect(error).toContain('looked up in "/Projects"');
    expect(error).toContain('Nothing was removed');
    expect(statements).toEqual([]);
  });

  it.each([
    [
      'the listing of the parent',
      'The server answered with more than a listing can hold. Select a subfolder instead.',
      'resolveById',
    ],
    [
      'the items of a parent that holds too many',
      'The folder holds more items than a listing can carry. Select a subfolder instead.',
      'resolveById',
    ],
    [
      'the request for the folder itself',
      'The server answered with more than a listing can hold. Select a subfolder instead.',
      'readFolderId',
    ],
  ] as const)(
    'gives the owner of a sync a sentence of its own, not the advice to select a subfolder, when %s is too large [WDSRC-R37]',
    async (_which, message, request) => {
      const tooLarge = () =>
        Promise.reject(new WebdavSourceError('LISTING_TOO_LARGE', message));
      const s = server(
        request === 'readFolderId'
          ? { readFolderId: tooLarge }
          : {
              readFolderId: () => Promise.reject(notFound()),
              resolveById: tooLarge,
            },
      );

      const { error, statements } = await failed(CONFIG, s.provider);

      expect(error).not.toContain('Select a subfolder');
      expect(error).toContain('more than one listing carries');
      expect(error).toContain('looked up in "/Projects"');
      expect(error).toContain('Nothing was removed');
      expect(error).toContain('the next run looks again');
      expect(statements).toEqual([]);
    },
  );

  it.each([
    ['UNREACHABLE', 'The server did not answer in time.'],
    ['SERVER_ERROR', 'The server answered 503 for "/Projects/Alpha".'],
    [
      'FORBIDDEN',
      'The server refused access to "/Projects/Alpha". The account may lack permission for it.',
    ],
  ] as const)(
    'fails with the server’s own words when it cannot answer for the folder (%s), and looks no further [WDSRC-R37]',
    async (code, message) => {
      const s = server({
        readFolderId: () =>
          Promise.reject(new WebdavSourceError(code, message)),
      });

      const { error, statements } = await failed(CONFIG, s.provider);

      expect(error).toBe(message);
      expect(s.resolveById).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
    },
  );

  it('reads a refusal below the top folder as the folder’s permission, since the run proved the password a moment ago [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () =>
        Promise.reject(
          new WebdavSourceError(
            'UNAUTHORIZED',
            'The server refused the user name or password.',
          ),
        ),
    });

    const { error } = await failed(CONFIG, s.provider);

    expect(error).toBe(
      'The server refused access to this folder. The account may lack permission for it.',
    );
  });

  it('fails a sync whose row lost the id of its folder or the parent, rather than guessing [WDSRC-R37]', async () => {
    const s = server();

    for (const lost of [
      { remoteId: null },
      { parentPath: null },
      { remoteId: undefined, parentPath: undefined },
    ]) {
      const { error, statements } = await failed(
        { ...CONFIG, ...lost },
        s.provider,
      );
      expect(error).toContain('cannot find the folder again');
      expect(error).toContain('Nothing was removed');
      expect(statements).toEqual([]);
    }
    expect(s.readFolderId).not.toHaveBeenCalled();
    expect(s.resolveById).not.toHaveBeenCalled();
  });

  it('fails a sync whose remembered name no path can be made of, and asks the server nothing [WDSRC-R37]', async () => {
    const s = server();

    for (const itemName of ['..', 'a\\b']) {
      const { error, statements } = await failed(
        { ...CONFIG, itemName },
        s.provider,
      );
      expect(error).toContain('is not one the server can take');
      expect(error).toContain('Nothing was removed');
      expect(statements).toEqual([]);
    }
    expect(s.readFolderId).not.toHaveBeenCalled();
    expect(s.resolveById).not.toHaveBeenCalled();
  });

  it('lets a fault that is no answer of the server surface as a fault [WDSRC-R37]', async () => {
    const s = server({
      readFolderId: () => Promise.reject(new TypeError('boom')),
    });

    await expect(resolved(CONFIG, s.provider)).rejects.toThrow('boom');
  });
});

describe('a project’s sync follows the server to a new address [WDSRC-R38]', () => {
  it('reads the folder through the connection it is given now, and the key holds no address [WDSRC-R38]', async () => {
    const moved: WebdavSession = {
      ...session,
      baseUrl: 'https://nas.example.org',
    };
    const s = server();

    const { session: carried } = await resolved(
      CONFIG,
      s.provider,
      encodeSession(moved),
    );

    // The same row, made for another address, is read at this one.
    expect(s.readFolderId).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://nas.example.org' }),
      '/Projects/Alpha',
    );
    expect(carried?.baseUrl).toBe('https://nas.example.org');
    expect(carried?.root).toEqual({ key: KEY, path: '/Projects/Alpha' });
    expect(KEY).not.toContain('nas.example');
  });

  it('asks the server only through the connection its run carries, whichever way it looks for the folder [WDSRC-R38]', async () => {
    // The run's connection is the sync owner's own, and a renamed folder is
    // looked for in its parent with it as well: nothing in the lookup reads
    // another member's connection.
    const s = server({
      readFolderId: () => Promise.reject(notFound()),
      resolveById: () =>
        Promise.resolve({
          name: 'Alpha 2027',
          path: '/Projects/Alpha 2027',
          remoteId: 'oc-fileid:1234',
        }),
    });

    await resolved(CONFIG, s.provider);

    const dialled = [
      ...s.readFolderId.mock.calls,
      ...s.resolveById.mock.calls,
    ].map(([used]) => used);
    expect(dialled).toHaveLength(2);
    for (const used of dialled) expect(used).toEqual(session);
  });
});
