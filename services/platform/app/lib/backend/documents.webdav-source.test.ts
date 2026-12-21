// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { backendFetch } from './api-client';
import { documentReadAdapters, documentWriteAdapters } from './documents';

vi.mock('./api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api-client')>()),
  backendFetch: vi.fn(),
}));

const ORG = { organizationId: 'org-1' };

function writeRow(name: string) {
  const row = documentWriteAdapters[name];
  if (row === undefined) throw new Error(`no adapter row for ${name}`);
  return row;
}

function invalidatedKeys(name: string): unknown[] {
  const invalidate = writeRow(name).invalidate;
  if (invalidate === undefined) throw new Error(`${name} declares none`);
  const invalidateQueries = vi.fn();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only invalidateQueries is exercised
  invalidate({ invalidateQueries } as never, ORG, ORG);
  return invalidateQueries.mock.calls.map(
    (call) => (call[0] as { queryKey: unknown }).queryKey,
  );
}

/**
 * The WebDAV file source's contract names, served over `/api/app/webdav-source`
 * (`backend/domains/webdav_source/routes.ts`): each row maps one name of
 * `contract/webdav-source.ts` to its route, method and body, and says which
 * reads a success refreshes.
 */
describe('the WebDAV source adapter rows', () => {
  beforeEach(() => {
    vi.mocked(backendFetch)
      .mockReset()
      .mockResolvedValue({ ok: true } as never);
  });

  it('reads the connection with a GET', async () => {
    const row = documentReadAdapters['webdav_source/queries:getConnection']?.(
      {},
      ORG,
    );
    expect(row?.queryKey).toEqual([
      'backend',
      'org-1',
      'webdav_source',
      'connection',
    ]);
    await row?.queryFn();
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/connection',
      { orgId: 'org-1' },
    );
  });

  it('cannot read without an organization', () => {
    expect(
      documentReadAdapters['webdav_source/queries:getConnection']?.({}, {}),
    ).toBeNull();
  });

  it('proves and saves a connection with a PUT of its three fields', async () => {
    await writeRow('webdav_source/actions:saveConnection').run(
      {
        organizationId: 'org-1',
        baseUrl: 'https://nas.example.com:5006',
        username: 'ada',
        password: 's3cret',
      },
      ORG,
    );
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/connection',
      {
        orgId: 'org-1',
        method: 'PUT',
        body: {
          baseUrl: 'https://nas.example.com:5006',
          username: 'ada',
          password: 's3cret',
        },
      },
    );
  });

  it('refuses to save a connection without its password', () => {
    expect(() =>
      writeRow('webdav_source/actions:saveConnection').run(
        { baseUrl: 'https://nas.example.com', username: 'ada' },
        ORG,
      ),
    ).toThrow('Missing password');
  });

  it('drops the connection with a DELETE and answers nothing', async () => {
    await expect(
      writeRow('webdav_source/mutations:disconnect').run(ORG, ORG),
    ).resolves.toBeNull();
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/connection',
      { orgId: 'org-1', method: 'DELETE' },
    );
  });

  it.each([
    [
      { folderId: 'webdav:https://nas#/Shared' },
      {
        folderId: 'webdav:https://nas#/Shared',
      },
    ],
    [{}, {}],
  ])('lists a folder from %j with the body %j', async (args, body) => {
    await writeRow('webdav_source/actions:listFiles').run(args, ORG);
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/list-files',
      { orgId: 'org-1', body },
    );
  });

  it('sends the picks as ticked, with the destination and the team', async () => {
    const selections = [
      { id: 'webdav:https://nas#/a', name: 'a', isFolder: true },
      {
        id: 'webdav:https://nas#/b.pdf',
        name: 'b.pdf',
        isFolder: false,
        size: 3,
      },
    ];
    await writeRow('webdav_source/actions:importFiles').run(
      {
        selections,
        importType: 'sync',
        teamId: 'team-1',
        destinationFolderId: 'folder-1',
      },
      ORG,
    );
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/import',
      {
        orgId: 'org-1',
        body: {
          selections,
          importType: 'sync',
          teamId: 'team-1',
          destinationFolderId: 'folder-1',
        },
      },
    );
  });

  it('leaves out the team and the destination it was not given', async () => {
    await writeRow('webdav_source/actions:importFiles').run(
      { selections: [], importType: 'one-time' },
      ORG,
    );
    expect(vi.mocked(backendFetch).mock.calls[0]?.[1]).toEqual({
      orgId: 'org-1',
      body: { selections: [], importType: 'one-time' },
    });
  });

  it('stops a sync by its config id, escaped, and answers nothing', async () => {
    await expect(
      writeRow('webdav_source/mutations:cancelSyncConfig').run(
        { configId: 'cfg/1' },
        ORG,
      ),
    ).resolves.toBeNull();
    expect(vi.mocked(backendFetch)).toHaveBeenCalledWith(
      '/webdav-source/sync-configs/cfg%2F1/cancel',
      { orgId: 'org-1', body: {} },
    );
  });

  describe('what a success refreshes', () => {
    it.each([
      'webdav_source/actions:saveConnection',
      'webdav_source/mutations:disconnect',
    ])('%s refreshes the connection read', (name) => {
      expect(invalidatedKeys(name)).toContainEqual([
        'backend',
        'org-1',
        'webdav_source',
      ]);
    });

    // A sync import files a sync root as a folder; stopping one changes the
    // folder's row: the folder and document families move with them.
    it.each([
      'webdav_source/actions:importFiles',
      'webdav_source/mutations:cancelSyncConfig',
    ])('%s refreshes the folders and the documents', (name) => {
      const keys = invalidatedKeys(name);
      expect(keys).toContainEqual(['backend', 'org-1', 'folder']);
      expect(keys).toContainEqual(['backend', 'org-1', 'document']);
    });

    it('lists a folder without refreshing anything', () => {
      expect(
        writeRow('webdav_source/actions:listFiles').invalidate,
      ).toBeUndefined();
    });
  });
});
